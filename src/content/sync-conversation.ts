import type { ContactRef } from '@/content/detect-conversation';
import { getSelfName } from '@/content/detect-conversation';
import {
  extractThreadHistory,
  type HistoryTruncationReason,
} from '@/content/thread-history';
import { readWatermark } from '@/content/read-watermark';
import { readSyncRecipient } from '@/content/read-recipient';
import { resolveCleanProfileUrl } from '@/content/resolve-profile-url';
import { sendSyncEmail } from '@/content/send-sync';
import { openDraftFallback } from '@/content/draft-fallback';
import {
  composeJarvisEnvelope,
  type ComposerMessage,
  type JarvisEnvelope,
} from '@/shared/composer';
import { filterMessagesByScope } from '@/shared/scope-filter';
import type { ScopeId } from '@/shared/scopes';
import type { AppError } from '@/shared/messages';
import type { WatermarkValue } from '@/shared/watermark';

/**
 * The conversation could not be read from the DOM. Kept separate from
 * `SEND_FAILED` so the single-thread UI can show its existing copy.
 */
export const CONVERSATION_READ_FAILED = 'CONVERSATION_READ_FAILED';

/**
 * The stored watermark could not be read. Kept separate from other storage
 * failures because nothing was sent and the UI says so explicitly.
 */
export const WATERMARK_READ_FAILED = 'WATERMARK_READ_FAILED';

export type SyncOutcome =
  | {
      status: 'synced';
      messageCount: number;
      watermarkAdvanced: boolean;
      /**
       * Older messages existed but were not loaded. The send is still a
       * success, but it covers only a window of the thread.
       */
      historyTruncated?: boolean;
      truncationReason?: HistoryTruncationReason;
      /**
       * Gmail accepted the message, but the sync point could not be persisted.
       * Callers must not claim that sync progress moved.
       */
      watermarkError?: AppError;
    }
  | { status: 'skipped'; reason: 'no-new-messages' }
  | {
      status: 'failed';
      error: AppError;
      /**
       * Present once an envelope was composed, so the single-thread UI can
       * offer Retry/Open draft without composing again.
       */
      envelope?: JarvisEnvelope;
      /**
       * Set only when `AUTH_FAILED` was handled by this service:
       * - `opened`: the Gmail compose fallback was opened; show the confirm UI.
       * - `failed`: opening the fallback failed; show a plain error.
       */
      draftFallback?: 'opened' | 'failed';
    };

export interface SyncConversationArgs {
  threadRoot: HTMLElement;
  contact: ContactRef;
  scope: ScopeId;
  /**
   * Pre-extracted messages (selection mode). When present they are sent as-is,
   * exactly like the previous selection-mode path, and the watermark is not
   * read because the scope does not filter.
   */
  messages?: ComposerMessage[];
  /**
   * Set by a batch extractor when the per-thread history loader could not read
   * the whole thread. Ignored when `messages` is absent, because this service
   * owns extraction in that path.
   */
  historyTruncated?: boolean;
  truncationReason?: HistoryTruncationReason;
  /**
   * Defaults to `true`, preserving the single-thread behavior. Batch callers
   * pass `false` so an auth failure is returned instead of opening one Gmail
   * compose tab per conversation.
   */
  allowDraftFallback?: boolean;
  /** Injectable clock; defaults to now. */
  now?: Date;
  /**
   * Called after the envelope is composed and before the send attempt, so the
   * caller can keep its pending-sync state in sync without the service owning
   * UI state.
   */
  onComposed?: (envelope: JarvisEnvelope, scope: ScopeId) => void;
}

function toAppError(error: unknown, fallback: AppError): AppError {
  if (
    error !== null &&
    typeof error === 'object' &&
    typeof (error as AppError).code === 'string' &&
    typeof (error as AppError).message === 'string'
  ) {
    const candidate = error as AppError;
    return {
      code: candidate.code,
      message: candidate.message,
      retryable: typeof candidate.retryable === 'boolean' ? candidate.retryable : fallback.retryable,
    };
  }
  return fallback;
}

function readFailure(error: unknown): AppError {
  return toAppError(error, {
    code: CONVERSATION_READ_FAILED,
    message: 'Could not read the conversation.',
    retryable: true,
  });
}

function watermarkFailure(error: unknown): AppError {
  return toAppError(error, {
    code: WATERMARK_READ_FAILED,
    message: 'Could not read sync progress.',
    retryable: true,
  });
}

/**
 * Run one conversation through the existing compose/filter/send pipeline.
 *
 * The service owns no UI: it never shows a notice. The only side effect beyond
 * the send is the opt-in Gmail compose fallback, which callers can suppress.
 */
export async function syncConversation(args: SyncConversationArgs): Promise<SyncOutcome> {
  const now = args.now ?? new Date();
  let messages = args.messages;
  let historyTruncated = args.historyTruncated === true;
  let truncationReason = args.truncationReason;

  if (messages === undefined) {
    let extracted: ComposerMessage[];
    try {
      const history = await extractThreadHistory(args.threadRoot, args.contact, now, {
        scope: args.scope,
      });
      extracted = history.messages;
      historyTruncated = history.truncated;
      truncationReason = history.reason;
    } catch (error) {
      return { status: 'failed', error: readFailure(error) };
    }

    let watermark: WatermarkValue | null;
    try {
      watermark = await readWatermark(args.contact.contactUrl);
    } catch (error) {
      return {
        status: 'failed',
        error: {
          ...watermarkFailure(error),
          code: WATERMARK_READ_FAILED,
          retryable: true,
        },
      };
    }

    messages = filterMessagesByScope(extracted, args.scope, now, {
      watermarkFingerprint: watermark?.fingerprint ?? null,
      watermarkTimestampMs: watermark?.lastMessageTimestampMs ?? null,
    });
  }

  if (messages.length === 0) {
    return { status: 'skipped', reason: 'no-new-messages' };
  }

  let cleanUrl: string | null;
  let recipient: string;
  try {
    [cleanUrl, recipient] = await Promise.all([
      resolveCleanProfileUrl(args.contact.contactUrl),
      readSyncRecipient(),
    ]);
  } catch (error) {
    return {
      status: 'failed',
      error: toAppError(error, {
        code: 'STORAGE_FAILED',
        message: "Couldn't sync — could not read the saved sync recipient.",
        retryable: true,
      }),
    };
  }

  // Only `entire-thread` claims to cover the whole conversation. Time scopes
  // and `since-last-sync` cover a boundary/window on purpose, so a truncated
  // read must not stop their watermark from advancing: the boundary logic
  // already handles the loaded-window fallback. Suppressing it for
  // `since-last-sync` would resend the same new messages forever.
  const suppressWatermark = historyTruncated && args.scope === 'entire-thread';

  const envelope = composeJarvisEnvelope({
    contactName: args.contact.contactName,
    contactUrl: cleanUrl ?? args.contact.contactUrl,
    selfName: getSelfName(document),
    scope: args.scope,
    syncedAt: now,
    messages,
    recipient,
    ...(suppressWatermark ? { historyTruncated: true } : {}),
  });
  args.onComposed?.(envelope, args.scope);

  try {
    const result = await sendSyncEmail({
      contactUrl: args.contact.contactUrl,
      envelope,
      scope: args.scope,
    });
    return {
      status: 'synced',
      messageCount: messages.length,
      watermarkAdvanced: result.watermarkAdvanced,
      ...(historyTruncated ? { historyTruncated: true } : {}),
      ...(historyTruncated && truncationReason ? { truncationReason } : {}),
      ...(result.watermarkError ? { watermarkError: result.watermarkError } : {}),
    };
  } catch (error) {
    const appError = toAppError(error, {
      code: 'SEND_FAILED',
      message: 'Could not send the sync email.',
      retryable: true,
    });

    if (appError.code !== 'AUTH_FAILED' || args.allowDraftFallback === false) {
      return { status: 'failed', error: appError, envelope };
    }

    try {
      await openDraftFallback({ contactUrl: args.contact.contactUrl, envelope });
      return {
        status: 'failed',
        error: appError,
        envelope,
        draftFallback: 'opened',
      };
    } catch (fallbackError) {
      return {
        status: 'failed',
        error: toAppError(fallbackError, {
          code: 'SEND_FAILED',
          message: 'Could not open the draft. Try again.',
          retryable: true,
        }),
        envelope,
        draftFallback: 'failed',
      };
    }
  }
}
