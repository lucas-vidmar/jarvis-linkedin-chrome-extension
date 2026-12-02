import type { ContactRef } from '@/content/detect-conversation';
import type { HistoryTruncationReason } from '@/content/thread-history';
import type { AppError } from '@/shared/messages';
import type { ScopeId } from '@/shared/scopes';

/**
 * Shared types for the bulk sync queue.
 *
 * Kept separate from the queue implementation so the session reducer, the
 * navigation layer and the (future) progress UI can agree on the public shapes
 * without importing the queue's browser dependencies.
 */

export type BulkSessionPhase = 'idle' | 'selecting' | 'syncing' | 'cancelling' | 'complete';

/** Where a batch needed Google auth: before it started, or while it was running. */
export type BulkAuthStage = 'preflight' | 'mid-batch';

/**
 * Auth state exposed for the bulk UI (#15).
 *
 * `checking` is emitted while `GET_AUTH_STATUS` is in flight; `required` means
 * the batch stopped and the user must connect Google before retrying. The
 * queue owns the state, not the visual prompt.
 */
export type BulkAuthState = 'unknown' | 'checking' | 'connected' | 'required';

export interface BulkAuthSnapshot {
  state: BulkAuthState;
  /** Present only for `preflight`/`mid-batch` auth failures. */
  stage?: BulkAuthStage;
  /** Authenticated Google account, when the status check returned one. */
  email?: string;
}

export type BulkThreadOutcome =
  | {
      status: 'synced';
      messageCount: number;
      watermarkAdvanced: boolean;
      /**
       * Older history existed but could not be loaded; the synced set covers
       * only the loaded window and the watermark was kept.
       */
      historyTruncated?: boolean;
      truncationReason?: HistoryTruncationReason;
      /**
       * Gmail accepted the email, but the watermark could not be persisted.
       * The result is still `synced`, matching the single-thread service.
       */
      watermarkError?: AppError;
    }
  | {
      status: 'skipped';
      reason: 'no-new-messages' | 'group-thread';
      /** Set on `no-new-messages` when only part of the thread was readable. */
      historyTruncated?: boolean;
      truncationReason?: HistoryTruncationReason;
    }
  | { status: 'failed'; error: AppError }
  /** Cancellation stopped the batch before this thread was opened. */
  | { status: 'not-attempted' };

export interface BulkSyncCounts {
  total: number;
  synced: number;
  skipped: number;
  failed: number;
  notAttempted: number;
}

export interface BulkSessionState {
  phase: BulkSessionPhase;
  /** Threads owned by the current (or most recent) batch. */
  threadIds: string[];
  currentThreadId: string | null;
  results: Record<string, BulkThreadOutcome>;
  auth: BulkAuthSnapshot;
}

export interface BulkSyncSnapshot extends BulkSessionState {
  counts: BulkSyncCounts;
}

/**
 * Progress events consumed by the bulk action UI (#15). The queue owns no
 * visual UI of its own.
 */
export type BulkSyncEvent =
  | { type: 'auth-check-started' }
  | { type: 'auth-connected'; email?: string }
  | {
      type: 'auth-required';
      stage: BulkAuthStage;
      /** Thread whose send hit `AUTH_FAILED`; null for the preflight. */
      threadId: string | null;
      /** Threads the batch owned when auth failed, including not-yet-run ones. */
      threadIds: string[];
      message: string;
    }
  | { type: 'batch-started'; threadIds: string[]; scope: ScopeId }
  | {
      type: 'thread-started';
      threadId: string;
      index: number;
      total: number;
      /**
       * Sidebar title when the row is rendered. Useful while the thread is
       * still loading; the detected contact name arrives with the outcome.
       */
      contactName?: string;
    }
  | {
      type: 'thread-finished';
      threadId: string;
      index: number;
      total: number;
      outcome: BulkThreadOutcome;
    }
  | { type: 'batch-cancelling'; threadId: string | null }
  | { type: 'batch-completed'; cancelled: boolean; snapshot: BulkSyncSnapshot };

/** DOM event name used to mirror the in-memory subscription for UI modules. */
export const BULK_SYNC_EVENT = 'jarvis:bulk-sync-progress';

/** Result of opening and reading one thread, before watermark filtering. */
export interface ThreadContext {
  root: HTMLElement;
  /** Null only for a group thread, which is skipped before contact handling. */
  contact: ContactRef | null;
  group: boolean;
}
