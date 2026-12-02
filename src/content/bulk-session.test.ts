// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  countBulkOutcomes,
  createBulkSessionState,
  dispatchBulkSession,
  getBulkSessionState,
  getBulkSyncSnapshot,
  getFailedThreadIds,
  reduceBulkSession,
  resetBulkSession,
  subscribeToBulkSession,
} from '@/content/bulk-session';
import type { BulkThreadOutcome } from '@/content/bulk-sync-types';
import { resetDom, setDocumentUrl } from '@/content/test-fixtures/linkedin-dom';

const SYNCED: BulkThreadOutcome = {
  status: 'synced',
  messageCount: 2,
  watermarkAdvanced: true,
};
const FAILED: BulkThreadOutcome = {
  status: 'failed',
  error: { code: 'SEND_FAILED', message: 'nope', retryable: true },
};

afterEach(() => {
  resetBulkSession();
  resetDom();
});

describe('bulk session state machine', () => {
  it('moves idle -> selecting -> syncing -> complete', () => {
    expect(getBulkSessionState().phase).toBe('idle');

    dispatchBulkSession({ type: 'selection-changed', threadIds: ['2-one', '2-two'] });
    expect(getBulkSessionState().phase).toBe('selecting');
    expect(getBulkSessionState().threadIds).toEqual(['2-one', '2-two']);

    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two'] });
    expect(getBulkSessionState().phase).toBe('syncing');

    dispatchBulkSession({ type: 'thread-started', threadId: '2-one' });
    expect(getBulkSessionState().currentThreadId).toBe('2-one');

    dispatchBulkSession({
      type: 'thread-finished',
      threadId: '2-one',
      outcome: SYNCED,
    });
    expect(getBulkSessionState().currentThreadId).toBeNull();
    expect(getBulkSessionState().results['2-one']).toEqual(SYNCED);

    dispatchBulkSession({ type: 'complete' });
    expect(getBulkSessionState().phase).toBe('complete');
  });

  it('moves syncing -> cancelling -> complete', () => {
    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    dispatchBulkSession({ type: 'cancel' });
    expect(getBulkSessionState().phase).toBe('cancelling');
    dispatchBulkSession({ type: 'complete' });
    expect(getBulkSessionState().phase).toBe('complete');
  });

  it('ignores a selection change during a batch and after completion', () => {
    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two'] });
    dispatchBulkSession({ type: 'selection-changed', threadIds: ['2-three'] });
    expect(getBulkSessionState().threadIds).toEqual(['2-one', '2-two']);

    dispatchBulkSession({ type: 'complete' });
    dispatchBulkSession({ type: 'selection-changed', threadIds: ['2-three'] });
    expect(getBulkSessionState().phase).toBe('complete');
    expect(getBulkSessionState().threadIds).toEqual(['2-one', '2-two']);
  });

  it('starts a new batch from complete and clears old results', () => {
    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    dispatchBulkSession({
      type: 'thread-finished',
      threadId: '2-one',
      outcome: FAILED,
    });
    dispatchBulkSession({ type: 'complete' });

    dispatchBulkSession({ type: 'start', threadIds: ['2-two'] });
    expect(getBulkSessionState().phase).toBe('syncing');
    expect(getBulkSessionState().threadIds).toEqual(['2-two']);
    expect(getBulkSessionState().results).toEqual({});
  });

  it('does not start or cancel from invalid phases', () => {
    const idle = createBulkSessionState();
    expect(reduceBulkSession(idle, { type: 'cancel' })).toBe(idle);
    expect(reduceBulkSession(idle, { type: 'complete' })).toBe(idle);
    expect(reduceBulkSession(idle, { type: 'start', threadIds: [] })).toBe(idle);
  });

  it('keeps the session across SPA URL changes', () => {
    resetDom('https://www.linkedin.com/messaging/');
    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two'] });
    dispatchBulkSession({ type: 'thread-started', threadId: '2-one' });

    setDocumentUrl('https://www.linkedin.com/messaging/thread/2-one/');

    expect(getBulkSessionState().phase).toBe('syncing');
    expect(getBulkSessionState().threadIds).toEqual(['2-one', '2-two']);
    expect(getBulkSessionState().currentThreadId).toBe('2-one');
  });

  it('summarizes outcomes and returns only failed ids in batch order', () => {
    dispatchBulkSession({ type: 'start', threadIds: ['a', 'b', 'c', 'd'] });
    dispatchBulkSession({ type: 'thread-finished', threadId: 'a', outcome: SYNCED });
    dispatchBulkSession({ type: 'thread-finished', threadId: 'b', outcome: FAILED });
    dispatchBulkSession({
      type: 'thread-finished',
      threadId: 'c',
      outcome: { status: 'skipped', reason: 'group-thread' },
    });
    dispatchBulkSession({
      type: 'thread-finished',
      threadId: 'd',
      outcome: { status: 'not-attempted' },
    });

    const snapshot = getBulkSyncSnapshot();
    expect(snapshot.counts).toEqual({
      total: 4,
      synced: 1,
      skipped: 1,
      failed: 1,
      notAttempted: 1,
    });
    expect(getFailedThreadIds()).toEqual(['b']);
    expect(countBulkOutcomes(snapshot)).toEqual(snapshot.counts);
  });

  it('tracks auth preflight, required and connected states', () => {
    expect(getBulkSessionState().auth).toEqual({ state: 'unknown' });
    dispatchBulkSession({ type: 'selection-changed', threadIds: ['2-one'] });

    dispatchBulkSession({ type: 'auth-checking' });
    expect(getBulkSessionState().auth).toEqual({ state: 'checking' });
    // A preflight abort keeps the selection phase; no batch has started.
    expect(getBulkSessionState().phase).toBe('selecting');

    dispatchBulkSession({ type: 'auth-required', stage: 'preflight' });
    expect(getBulkSessionState().auth).toEqual({
      state: 'required',
      stage: 'preflight',
    });
    expect(getBulkSessionState().phase).toBe('selecting');

    dispatchBulkSession({ type: 'auth-connected', email: 'ada@example.com' });
    expect(getBulkSessionState().auth).toEqual({
      state: 'connected',
      email: 'ada@example.com',
    });

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    dispatchBulkSession({
      type: 'thread-finished',
      threadId: '2-one',
      outcome: FAILED,
    });
    dispatchBulkSession({ type: 'auth-required', stage: 'mid-batch' });
    dispatchBulkSession({ type: 'complete' });

    const snapshot = getBulkSyncSnapshot();
    expect(snapshot.phase).toBe('complete');
    expect(snapshot.auth).toEqual({
      state: 'required',
      stage: 'mid-batch',
    });
    expect(getFailedThreadIds()).toEqual(['2-one']);
  });

  it('notifies subscribers only when the state changes', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToBulkSession(listener);

    dispatchBulkSession({ type: 'start', threadIds: ['a'] });
    expect(listener).toHaveBeenCalledTimes(1);

    dispatchBulkSession({ type: 'cancel' });
    expect(listener).toHaveBeenCalledTimes(2);

    dispatchBulkSession({ type: 'cancel' });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    dispatchBulkSession({ type: 'complete' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
