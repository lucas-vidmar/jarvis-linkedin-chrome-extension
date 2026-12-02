import type {
  BulkAuthStage,
  BulkSessionPhase,
  BulkSessionState,
  BulkSyncCounts,
  BulkSyncSnapshot,
  BulkThreadOutcome,
} from '@/content/bulk-sync-types';

/**
 * Bulk session state machine.
 *
 * The state is module-local, not derived from the DOM, so LinkedIn's SPA
 * navigation (including the intentional thread changes made by the queue)
 * cannot clear it. Live selection ids come from `bulk-selection`; the session
 * only records which ids the current batch owns.
 *
 *   idle -> selecting -> syncing -> cancelling -> complete
 *                 \________/          |
 *                         \___________/ (complete)
 *
 * Terminal `complete` keeps the results so #15 can render a summary and retry
 * only the failed threads. A new `start` may begin from `idle`, `selecting` or
 * `complete`.
 */

export type BulkSessionAction =
  | { type: 'selection-changed'; threadIds: string[] }
  | { type: 'auth-checking' }
  | { type: 'auth-connected'; email?: string }
  | { type: 'auth-required'; stage: BulkAuthStage }
  | { type: 'start'; threadIds: string[] }
  | { type: 'thread-started'; threadId: string }
  | { type: 'thread-finished'; threadId: string; outcome: BulkThreadOutcome }
  | { type: 'cancel' }
  | { type: 'complete' }
  | { type: 'reset' };

export type BulkSessionListener = (state: BulkSessionState) => void;

function uniqueIds(threadIds: string[]): string[] {
  return Array.from(new Set(threadIds.filter((id) => id.length > 0)));
}

export function createBulkSessionState(): BulkSessionState {
  return {
    phase: 'idle',
    threadIds: [],
    currentThreadId: null,
    results: {},
    auth: { state: 'unknown' },
  };
}

export function reduceBulkSession(
  state: BulkSessionState,
  action: BulkSessionAction,
): BulkSessionState {
  switch (action.type) {
    case 'selection-changed': {
      // During a batch the selection belongs to the queue, not the list UI.
      // `complete` also keeps its results so a summary/retry survives the
      // successful rows being deselected.
      if (state.phase !== 'idle' && state.phase !== 'selecting') return state;
      const threadIds = uniqueIds(action.threadIds);
      const phase: BulkSessionPhase = threadIds.length > 0 ? 'selecting' : 'idle';
      if (
        phase === state.phase &&
        threadIds.length === state.threadIds.length &&
        threadIds.every((id, index) => id === state.threadIds[index])
      ) {
        return state;
      }
      return { ...state, phase, threadIds, currentThreadId: null };
    }

    case 'auth-checking': {
      if (state.auth.state === 'checking') return state;
      return { ...state, auth: { state: 'checking' } };
    }

    case 'auth-connected': {
      const email = action.email?.trim();
      if (
        state.auth.state === 'connected' &&
        state.auth.email === (email || undefined)
      ) {
        return state;
      }
      return {
        ...state,
        auth: email ? { state: 'connected', email } : { state: 'connected' },
      };
    }

    case 'auth-required': {
      if (state.auth.state === 'required' && state.auth.stage === action.stage) {
        return state;
      }
      return {
        ...state,
        auth: { state: 'required', stage: action.stage },
      };
    }

    case 'start': {
      if (state.phase === 'syncing' || state.phase === 'cancelling') return state;
      const threadIds = uniqueIds(action.threadIds);
      if (threadIds.length === 0) return state;
      return {
        phase: 'syncing',
        threadIds,
        currentThreadId: null,
        results: {},
        auth: state.auth,
      };
    }

    case 'thread-started': {
      if (state.phase !== 'syncing') return state;
      if (!state.threadIds.includes(action.threadId)) return state;
      if (state.currentThreadId === action.threadId) return state;
      return { ...state, currentThreadId: action.threadId };
    }

    case 'thread-finished': {
      if (state.phase !== 'syncing' && state.phase !== 'cancelling') return state;
      return {
        ...state,
        currentThreadId:
          state.currentThreadId === action.threadId ? null : state.currentThreadId,
        results: { ...state.results, [action.threadId]: action.outcome },
      };
    }

    case 'cancel': {
      if (state.phase !== 'syncing') return state;
      return { ...state, phase: 'cancelling' };
    }

    case 'complete': {
      if (state.phase !== 'syncing' && state.phase !== 'cancelling') return state;
      return { ...state, phase: 'complete', currentThreadId: null };
    }

    case 'reset':
      return createBulkSessionState();

    default:
      return state;
  }
}

let state: BulkSessionState = createBulkSessionState();
const listeners = new Set<BulkSessionListener>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener(state);
    } catch {
      // A broken UI listener must not stop the queue.
    }
  }
}

export function getBulkSessionState(): BulkSessionState {
  return state;
}

export function subscribeToBulkSession(listener: BulkSessionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dispatchBulkSession(action: BulkSessionAction): BulkSessionState {
  const next = reduceBulkSession(state, action);
  if (next === state) return state;
  state = next;
  notify();
  return state;
}

/** Test/debug helper. A page reload naturally resets the module. */
export function resetBulkSession(): void {
  state = createBulkSessionState();
  notify();
}

export function countBulkOutcomes(state: BulkSessionState): BulkSyncCounts {
  const counts: BulkSyncCounts = {
    total: state.threadIds.length,
    synced: 0,
    skipped: 0,
    failed: 0,
    notAttempted: 0,
  };
  for (const threadId of state.threadIds) {
    const outcome = state.results[threadId];
    if (!outcome) continue;
    switch (outcome.status) {
      case 'synced':
        counts.synced += 1;
        break;
      case 'skipped':
        counts.skipped += 1;
        break;
      case 'failed':
        counts.failed += 1;
        break;
      case 'not-attempted':
        counts.notAttempted += 1;
        break;
    }
  }
  return counts;
}

export function getBulkSyncSnapshot(stateValue: BulkSessionState = state): BulkSyncSnapshot {
  return { ...stateValue, counts: countBulkOutcomes(stateValue) };
}

/** Failed thread ids in batch order, the input to Retry Failed. */
export function getFailedThreadIds(stateValue: BulkSessionState = state): string[] {
  return stateValue.threadIds.filter(
    (threadId) => stateValue.results[threadId]?.status === 'failed',
  );
}
