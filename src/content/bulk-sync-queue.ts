import type { ContactRef } from '@/content/detect-conversation';
import {
  countBulkOutcomes,
  dispatchBulkSession,
  getBulkSessionState,
  getBulkSyncSnapshot,
  getFailedThreadIds,
  resetBulkSession,
  subscribeToBulkSession,
} from '@/content/bulk-session';
import type {
  BulkSyncEvent,
  BulkSyncSnapshot,
  BulkThreadOutcome,
  ThreadContext,
} from '@/content/bulk-sync-types';
import { BULK_SYNC_EVENT } from '@/content/bulk-sync-types';
import { getSelectedThreadIds, subscribeToBulkSelection } from '@/content/bulk-selection';
import { getAuthStatus } from '@/content/auth-status';
import { getConversationRowTitle } from '@/content/conversation-list';
import { readWatermark } from '@/content/read-watermark';
import {
  extractThreadHistory,
  type ThreadHistoryResult,
} from '@/content/thread-history';
import {
  CONVERSATION_READ_FAILED,
  syncConversation,
  WATERMARK_READ_FAILED,
  type SyncConversationArgs,
  type SyncOutcome,
} from '@/content/sync-conversation';
import {
  endBulkSync,
  isBulkSyncActive,
  resetSyncLocks,
  tryBeginBulkSync,
} from '@/content/sync-lock';
import {
  captureThreadIdentity,
  findThreadRow,
  openConversationThread,
  waitForThreadReady,
  type ThreadIdentity,
} from '@/content/thread-navigation';
import type { AppError } from '@/shared/messages';
import { filterMessagesByScope } from '@/shared/scope-filter';
import type { ScopeId } from '@/shared/scopes';
import type { WatermarkValue } from '@/shared/watermark';

export const BULK_DELAY_MIN_MS = 500;
export const BULK_DELAY_MAX_MS = 1500;

/** User-facing copy for the bulk auth prompt (#15 may replace the visual). */
export const BULK_AUTH_REQUIRED_MESSAGE =
  'Connect Google before syncing. Bulk sync is paused so no Gmail tabs are opened.';
export const BULK_AUTH_LOST_MESSAGE =
  'Google sign-in expired, so bulk sync stopped. Reconnect, then retry the failed conversations.';

export interface BulkAuthStatus {
  connected: boolean;
  email?: string;
}

export interface BulkSyncDependencies {
  /** Read the sidebar row before navigation so the wait can verify identity. */
  captureThreadIdentity: (threadId: string) => ThreadIdentity | null;
  openThread: (threadId: string) => Promise<void>;
  awaitThread: (
    threadId: string,
    expectedIdentity: ThreadIdentity | null,
  ) => Promise<ThreadContext>;
  /** Non-interactive Google auth check; must succeed before the batch starts. */
  checkAuthStatus: () => Promise<BulkAuthStatus>;
  readWatermark: (contactUrl: string) => Promise<WatermarkValue | null>;
  extractHistory: (
    root: HTMLElement,
    contact: ContactRef,
    now: Date,
    options: { scope: ScopeId; isCancelled: () => boolean },
  ) => Promise<ThreadHistoryResult>;
  syncConversation: (args: SyncConversationArgs) => Promise<SyncOutcome>;
  now: () => Date;
  random: () => number;
  /** Delay between threads, injectable for fake-timer tests. */
  sleep: (timeoutMs: number) => Promise<void>;
  /** Sidebar title for the progress event while the thread loads. */
  describeThread: (threadId: string) => string;
}

function defaultSleep(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, timeoutMs);
  });
}

const defaultDependencies: BulkSyncDependencies = {
  captureThreadIdentity,
  openThread: async (threadId) => {
    openConversationThread(threadId);
  },
  awaitThread: (threadId, expectedIdentity) =>
    waitForThreadReady(threadId, { expectedIdentity }),
  checkAuthStatus: getAuthStatus,
  readWatermark,
  extractHistory: (root, contact, now, options) =>
    extractThreadHistory(root, contact, now, options),
  syncConversation,
  now: () => new Date(),
  random: Math.random,
  sleep: defaultSleep,
  describeThread: (threadId) => {
    const row = findThreadRow(threadId);
    return row ? getConversationRowTitle(row.row) : '';
  },
};

function resolveDependencies(
  overrides: Partial<BulkSyncDependencies> = {},
): BulkSyncDependencies {
  return { ...defaultDependencies, ...overrides };
}

function uniqueThreadIds(threadIds: string[]): string[] {
  return Array.from(new Set(threadIds.filter((threadId) => threadId.length > 0)));
}

/**
 * Randomized inter-thread pacing in the inclusive 500–1500 ms range. The
 * queue never reads or sends in parallel; this delay is the only overlap-free
 * gap between two complete conversations.
 */
export function bulkDelayMs(random: () => number = Math.random): number {
  const raw = random();
  const value = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999) : 0;
  return (
    BULK_DELAY_MIN_MS +
    Math.floor(value * (BULK_DELAY_MAX_MS - BULK_DELAY_MIN_MS + 1))
  );
}

function isAppError(error: unknown): error is AppError {
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function toBulkError(error: unknown, fallback: AppError): AppError {
  if (!isAppError(error)) return fallback;
  return {
    code: error.code,
    message: error.message,
    retryable:
      typeof (error as { retryable?: unknown }).retryable === 'boolean'
        ? error.retryable
        : fallback.retryable,
  };
}

function mapSyncOutcome(outcome: SyncOutcome): BulkThreadOutcome {
  switch (outcome.status) {
    case 'synced':
      return {
        status: 'synced',
        messageCount: outcome.messageCount,
        watermarkAdvanced: outcome.watermarkAdvanced,
        ...(outcome.historyTruncated ? { historyTruncated: true } : {}),
        ...(outcome.historyTruncated && outcome.truncationReason
          ? { truncationReason: outcome.truncationReason }
          : {}),
        ...(outcome.watermarkError ? { watermarkError: outcome.watermarkError } : {}),
      };
    case 'skipped':
      return { status: 'skipped', reason: 'no-new-messages' };
    case 'failed':
      return { status: 'failed', error: outcome.error };
  }
}

async function processThread(
  threadId: string,
  scope: ScopeId,
  deps: BulkSyncDependencies,
): Promise<BulkThreadOutcome> {
  // Capture the selected row's identity *before* the click/navigation starts.
  // LinkedIn can update the URL before replacing the old thread DOM, so this
  // is the only reliable way to know which contact the new URL should show.
  let expectedIdentity: ThreadIdentity | null = null;
  try {
    expectedIdentity = deps.captureThreadIdentity(threadId);
  } catch {
    expectedIdentity = null;
  }

  try {
    await deps.openThread(threadId);
  } catch (error) {
    return {
      status: 'failed',
      error: toBulkError(error, {
        code: 'THREAD_LOAD_FAILED',
        message: 'Could not open the conversation.',
        retryable: true,
      }),
    };
  }

  let context: ThreadContext;
  try {
    context = await deps.awaitThread(threadId, expectedIdentity);
  } catch (error) {
    return {
      status: 'failed',
      error: toBulkError(error, {
        code: 'THREAD_LOAD_FAILED',
        message: 'Could not read the conversation.',
        retryable: true,
      }),
    };
  }

  if (context.group) {
    return { status: 'skipped', reason: 'group-thread' };
  }
  const contact = context.contact;
  if (!contact) {
    return {
      status: 'failed',
      error: {
        code: 'CONTACT_DETECTION_FAILED',
        message: 'Could not identify the conversation contact.',
        retryable: true,
      },
    };
  }

  const now = deps.now();

  let watermark: WatermarkValue | null;
  try {
    watermark = await deps.readWatermark(contact.contactUrl);
  } catch (error) {
    const base = toBulkError(error, {
      code: WATERMARK_READ_FAILED,
      message: 'Could not read sync progress.',
      retryable: true,
    });
    return {
      status: 'failed',
      error: { ...base, code: WATERMARK_READ_FAILED, retryable: true },
    };
  }

  let history: ThreadHistoryResult;
  try {
    history = await deps.extractHistory(context.root, contact, now, {
      scope,
      isCancelled: () => cancellationRequested,
    });
  } catch (error) {
    const base = toBulkError(error, {
      code: CONVERSATION_READ_FAILED,
      message: 'Could not read the conversation.',
      retryable: true,
    });
    return {
      status: 'failed',
      error: { ...base, code: CONVERSATION_READ_FAILED, retryable: true },
    };
  }

  // Cancellation during scroll loading must not send the partial window. The
  // thread is left un-attempted, matching the queue's between-thread rule.
  if (history.cancelled) {
    return { status: 'not-attempted' };
  }

  // Each thread is filtered with its own watermark before the reusable
  // single-thread service is called with the already-filtered messages.
  const messages = filterMessagesByScope(history.messages, scope, now, {
    watermarkFingerprint: watermark?.fingerprint ?? null,
    watermarkTimestampMs: watermark?.lastMessageTimestampMs ?? null,
  });

  if (messages.length === 0) {
    return {
      status: 'skipped',
      reason: 'no-new-messages',
      ...(history.truncated ? { historyTruncated: true } : {}),
      ...(history.truncated && history.reason ? { truncationReason: history.reason } : {}),
    };
  }

  try {
    const outcome = await deps.syncConversation({
      threadRoot: context.root,
      contact,
      scope,
      messages,
      historyTruncated: history.truncated,
      ...(history.reason ? { truncationReason: history.reason } : {}),
      // One compose tab per auth failure would be hostile in a batch; #14
      // owns the bulk-safe auth preflight/prompt.
      allowDraftFallback: false,
      now,
    });
    return mapSyncOutcome(outcome);
  } catch (error) {
    return {
      status: 'failed',
      error: toBulkError(error, {
        code: 'SEND_FAILED',
        message: 'Could not send the sync email.',
        retryable: true,
      }),
    };
  }
}

const eventListeners = new Set<(event: BulkSyncEvent) => void>();

export function subscribeToBulkSyncEvents(
  listener: (event: BulkSyncEvent) => void,
): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

function emitBulkSyncEvent(event: BulkSyncEvent): void {
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch {
      // Progress consumers must not break the queue.
    }
  }
  if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent<BulkSyncEvent>(BULK_SYNC_EVENT, { detail: event }));
  }
}

function safeDescribeThread(deps: BulkSyncDependencies, threadId: string): string {
  try {
    return deps.describeThread(threadId);
  } catch {
    return '';
  }
}

function authFailureOutcome(): BulkThreadOutcome {
  return {
    status: 'failed',
    error: {
      code: 'AUTH_FAILED',
      message: 'Google sign-in is required. Reconnect and retry these conversations.',
      retryable: true,
    },
  };
}

/**
 * Run `GET_AUTH_STATUS` before anything is opened or sent. Returns the
 * auth-required snapshot when the batch must not start, or null to proceed.
 */
async function runAuthPreflight(
  threadIds: string[],
  deps: BulkSyncDependencies,
): Promise<BulkSyncSnapshot | null> {
  dispatchBulkSession({ type: 'auth-checking' });
  emitBulkSyncEvent({ type: 'auth-check-started' });

  let status: BulkAuthStatus | null = null;
  try {
    status = await deps.checkAuthStatus();
  } catch {
    // A failed status check is not proof of a connection; never start blind.
    status = null;
  }

  if (!status?.connected) {
    dispatchBulkSession({ type: 'auth-required', stage: 'preflight' });
    emitBulkSyncEvent({
      type: 'auth-required',
      stage: 'preflight',
      threadId: null,
      threadIds: [...threadIds],
      message: BULK_AUTH_REQUIRED_MESSAGE,
    });
    return getBulkSyncSnapshot();
  }

  const email = status.email?.trim() || undefined;
  dispatchBulkSession({ type: 'auth-connected', email });
  emitBulkSyncEvent({ type: 'auth-connected', ...(email ? { email } : {}) });
  return null;
}

async function runBatch(
  threadIds: string[],
  scope: ScopeId,
  deps: BulkSyncDependencies,
): Promise<BulkSyncSnapshot> {
  const authAbortSnapshot = await runAuthPreflight(threadIds, deps);
  if (authAbortSnapshot !== null) return authAbortSnapshot;

  dispatchBulkSession({ type: 'start', threadIds });
  emitBulkSyncEvent({ type: 'batch-started', threadIds: [...threadIds], scope });

  let authFailureThreadId: string | null = null;

  try {
    for (let index = 0; index < threadIds.length; index += 1) {
      if (cancellationRequested) break;
      const threadId = threadIds[index]!;
      const contactName = safeDescribeThread(deps, threadId);

      dispatchBulkSession({ type: 'thread-started', threadId });
      emitBulkSyncEvent({
        type: 'thread-started',
        threadId,
        index,
        total: threadIds.length,
        ...(contactName ? { contactName } : {}),
      });

      const outcome = await processThread(threadId, scope, deps);
      dispatchBulkSession({ type: 'thread-finished', threadId, outcome });
      emitBulkSyncEvent({
        type: 'thread-finished',
        threadId,
        index,
        total: threadIds.length,
        outcome,
      });

      // An expired token is global, not thread-specific. Stop immediately so
      // the batch does not fail N times or open a compose tab per thread.
      if (outcome.status === 'failed' && outcome.error.code === 'AUTH_FAILED') {
        authFailureThreadId = threadId;
        break;
      }

      // Cancellation takes effect between conversations: the in-flight one
      // above was allowed to finish, the next one is never opened.
      if (cancellationRequested) break;

      if (index < threadIds.length - 1) {
        await deps.sleep(bulkDelayMs(deps.random));
      }
    }
  } catch {
    // Per-thread work is already isolated by `processThread`. A failure here
    // can only come from pacing or a progress listener; stop the batch and let
    // the finally block mark the untouched threads not-attempted.
  } finally {
    // Anything the loop did not reach is explicitly recorded so the summary
    // cannot imply success. After an auth failure the untouched threads are
    // failed (not `not-attempted`) so Retry Failed re-runs all of them after
    // the user reconnects.
    const state = getBulkSessionState();
    for (let index = 0; index < threadIds.length; index += 1) {
      const threadId = threadIds[index]!;
      if (state.results[threadId]) continue;
      const outcome: BulkThreadOutcome =
        authFailureThreadId === null ? { status: 'not-attempted' } : authFailureOutcome();
      dispatchBulkSession({ type: 'thread-finished', threadId, outcome });
      emitBulkSyncEvent({
        type: 'thread-finished',
        threadId,
        index,
        total: threadIds.length,
        outcome,
      });
    }

    if (authFailureThreadId !== null) {
      dispatchBulkSession({ type: 'auth-required', stage: 'mid-batch' });
      emitBulkSyncEvent({
        type: 'auth-required',
        stage: 'mid-batch',
        threadId: authFailureThreadId,
        threadIds: [...threadIds],
        message: BULK_AUTH_LOST_MESSAGE,
      });
    }
    dispatchBulkSession({ type: 'complete' });
  }

  const cancelled = cancellationRequested;
  const snapshot = getBulkSyncSnapshot();
  emitBulkSyncEvent({ type: 'batch-completed', cancelled, snapshot });
  return snapshot;
}

export type BulkSyncStartReason =
  | 'empty'
  | 'running'
  | 'single-thread-active'
  | 'no-failed-threads';

export type BulkSyncStartResult =
  | { started: true; completion: Promise<BulkSyncSnapshot> }
  | { started: false; reason: BulkSyncStartReason };

export interface StartBulkSyncOptions {
  /** Defaults to the ids currently selected in the conversation list. */
  threadIds?: string[];
  /** Defaults to `since-last-sync`, the bulk-safe default. */
  scope?: ScopeId;
  deps?: Partial<BulkSyncDependencies>;
}

let activeRun: Promise<BulkSyncSnapshot> | null = null;
let cancellationRequested = false;
let initialized = false;
let unsubscribeSelection: (() => void) | null = null;

/**
 * Wire the session's `selecting` state to the existing conversation-list
 * selection. Safe to call more than once; the content script calls it at
 * startup. Programmatic callers can still pass explicit ids to
 * `startBulkSync`.
 */
export function initializeBulkSyncQueue(): void {
  if (initialized) return;
  initialized = true;
  unsubscribeSelection = subscribeToBulkSelection((snapshot) => {
    dispatchBulkSession({ type: 'selection-changed', threadIds: snapshot.threadIds });
  });
  dispatchBulkSession({
    type: 'selection-changed',
    threadIds: getSelectedThreadIds(),
  });
}

export function stopBulkSyncQueue(): void {
  unsubscribeSelection?.();
  unsubscribeSelection = null;
  initialized = false;
}

/**
 * Start a sequential batch. Returns immediately with the completion promise;
 * consumers subscribe to `subscribeToBulkSyncEvents` for progress.
 */
export function startBulkSync(options: StartBulkSyncOptions = {}): BulkSyncStartResult {
  const threadIds = uniqueThreadIds(options.threadIds ?? getSelectedThreadIds());
  if (threadIds.length === 0) {
    return { started: false, reason: 'empty' };
  }
  if (activeRun !== null || getBulkSessionState().phase === 'syncing') {
    return { started: false, reason: 'running' };
  }
  if (!tryBeginBulkSync()) {
    return {
      started: false,
      reason: isBulkSyncActive() ? 'running' : 'single-thread-active',
    };
  }

  const scope = options.scope ?? 'since-last-sync';
  const deps = resolveDependencies(options.deps);
  cancellationRequested = false;
  // `runBatch` dispatches `start` only after the auth preflight passes, so a
  // disconnected user never sees the session enter `syncing`.

  const completion = runBatch(threadIds, scope, deps).finally(() => {
    endBulkSync();
    activeRun = null;
    cancellationRequested = false;
  });
  activeRun = completion;
  return { started: true, completion };
}

/** Rerun only threads whose most recent outcome was `failed`. */
export function retryFailedBulkSync(
  options: Omit<StartBulkSyncOptions, 'threadIds'> = {},
): BulkSyncStartResult {
  const failedThreadIds = getFailedThreadIds();
  if (failedThreadIds.length === 0) {
    return { started: false, reason: 'no-failed-threads' };
  }
  return startBulkSync({ ...options, threadIds: failedThreadIds });
}

/**
 * Request cancellation. The in-flight thread is allowed to finish; the queue
 * then marks every remaining thread `not-attempted`.
 */
export function cancelBulkSync(): boolean {
  if (getBulkSessionState().phase !== 'syncing') return false;
  cancellationRequested = true;
  dispatchBulkSession({ type: 'cancel' });
  emitBulkSyncEvent({
    type: 'batch-cancelling',
    threadId: getBulkSessionState().currentThreadId,
  });
  return true;
}

export function isBulkSyncRunning(): boolean {
  return activeRun !== null;
}

export function getBulkSyncStateSnapshot(): BulkSyncSnapshot {
  return getBulkSyncSnapshot(getBulkSessionState());
}

export { countBulkOutcomes, subscribeToBulkSession };

/** Test helper: clear all module state and locks. */
export function resetBulkSyncRuntime(): void {
  cancellationRequested = false;
  activeRun = null;
  stopBulkSyncQueue();
  resetBulkSession();
  resetSyncLocks();
  eventListeners.clear();
}
