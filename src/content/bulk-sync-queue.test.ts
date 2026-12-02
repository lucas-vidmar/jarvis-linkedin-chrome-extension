// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BULK_AUTH_LOST_MESSAGE,
  BULK_AUTH_REQUIRED_MESSAGE,
  BULK_DELAY_MAX_MS,
  BULK_DELAY_MIN_MS,
  bulkDelayMs,
  cancelBulkSync,
  getBulkSyncStateSnapshot,
  resetBulkSyncRuntime,
  retryFailedBulkSync,
  startBulkSync,
  subscribeToBulkSyncEvents,
  type BulkSyncDependencies,
} from '@/content/bulk-sync-queue';
import { getBulkSessionState } from '@/content/bulk-session';
import type { BulkSyncEvent, BulkSyncSnapshot, ThreadContext } from '@/content/bulk-sync-types';
import type { ThreadHistoryResult } from '@/content/thread-history';
import {
  beginSingleThreadSync,
  endSingleThreadSync,
  isBulkSyncActive,
  isSingleThreadSyncActive,
} from '@/content/sync-lock';
import {
  ThreadLoadTimeoutError,
  captureThreadIdentity,
  waitForThreadReady,
} from '@/content/thread-navigation';
import type { ComposerMessage } from '@/shared/composer';
import type { SyncOutcome } from '@/content/sync-conversation';
import {
  renderConversationList,
  renderThreadWithGroups,
  resetDom,
  setDocumentUrl,
} from '@/content/test-fixtures/linkedin-dom';

const NOW = new Date('2026-08-14T12:00:00Z');
const FINGERPRINT_A = 'a'.repeat(64);
const FINGERPRINT_B = 'b'.repeat(64);

interface Harness {
  deps: BulkSyncDependencies;
  opens: string[];
  sends: Array<{
    contactUrl: string;
    texts: string[];
    scope: string;
    allowDraftFallback?: boolean;
    historyTruncated?: boolean;
  }>;
  delays: number[];
  readWatermarks: string[];
  activeSends: number;
  maxActiveSends: number;
}

function history(
  messages: ComposerMessage[],
  overrides: Partial<ThreadHistoryResult> = {},
): ThreadHistoryResult {
  return { messages, truncated: false, rounds: 0, cancelled: false, ...overrides };
}

function message(
  text: string,
  fingerprint: string,
  timestampMs = NOW.getTime() - 1_000,
): ComposerMessage {
  return { senderKey: 'contact', timestampMs, text, fingerprint };
}

function contactFor(threadId: string) {
  return {
    contactName: `Contact ${threadId}`,
    contactUrl: `https://www.linkedin.com/in/${threadId}`,
  };
}

function makeHarness(overrides: Partial<BulkSyncDependencies> = {}): Harness {
  const opens: string[] = [];
  const sends: Harness['sends'] = [];
  const delays: number[] = [];
  const readWatermarks: string[] = [];
  let activeSends = 0;

  const deps: BulkSyncDependencies = {
    captureThreadIdentity: () => null,
    openThread: async (threadId) => {
      opens.push(threadId);
    },
    awaitThread: async (threadId): Promise<ThreadContext> => ({
      root: document.createElement('div'),
      contact: contactFor(threadId),
      group: false,
    }),
    checkAuthStatus: async () => ({ connected: true }),
    readWatermark: async (contactUrl) => {
      readWatermarks.push(contactUrl);
      return null;
    },
    extractHistory: async () => history([message('hello', FINGERPRINT_A)]),
    syncConversation: async (args) => {
      activeSends += 1;
      harness.maxActiveSends = Math.max(harness.maxActiveSends, activeSends);
      sends.push({
        contactUrl: args.contact.contactUrl,
        texts: (args.messages ?? []).map((entry) => entry.text),
        scope: args.scope,
        allowDraftFallback: args.allowDraftFallback,
        ...(args.historyTruncated ? { historyTruncated: true } : {}),
      });
      await Promise.resolve();
      activeSends -= 1;
      return {
        status: 'synced',
        messageCount: args.messages?.length ?? 0,
        watermarkAdvanced: true,
      };
    },
    now: () => NOW,
    random: () => 0,
    sleep: async (timeoutMs) => {
      delays.push(timeoutMs);
    },
    describeThread: () => '',
    ...overrides,
  };

  const harness: Harness = {
    deps,
    opens,
    sends,
    delays,
    readWatermarks,
    activeSends: 0,
    maxActiveSends: 0,
  };
  return harness;
}

function completionOf(result: ReturnType<typeof startBulkSync>): Promise<BulkSyncSnapshot> {
  if (!result.started) {
    throw new Error(`batch did not start: ${result.reason}`);
  }
  return result.completion;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  resetDom('https://www.linkedin.com/messaging/');
});

afterEach(() => {
  vi.useRealTimers();
  resetBulkSyncRuntime();
  resetDom('https://www.linkedin.com/messaging/');
});

describe('bulk sync queue sequencing', () => {
  it('processes threads strictly sequentially with the 500–1500 ms pacing', async () => {
    vi.useFakeTimers();
    const pacedDelays: number[] = [];
    const harness = makeHarness({
      sleep: (timeoutMs) => {
        pacedDelays.push(timeoutMs);
        return new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        });
      },
    });
    const events: BulkSyncEvent[] = [];
    subscribeToBulkSyncEvents((event) => events.push(event));

    const completion = completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b', '2-c'], deps: harness.deps }),
    );
    await vi.runAllTimersAsync();
    const snapshot = await completion;

    expect(harness.opens).toEqual(['2-a', '2-b', '2-c']);
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-a',
      'https://www.linkedin.com/in/2-b',
      'https://www.linkedin.com/in/2-c',
    ]);
    expect(harness.maxActiveSends).toBe(1);
    // One randomized gap between each pair, never after the last thread.
    expect(pacedDelays).toEqual([BULK_DELAY_MIN_MS, BULK_DELAY_MIN_MS]);
    expect(snapshot.counts).toMatchObject({ total: 3, synced: 3, failed: 0 });
    expect(snapshot.phase).toBe('complete');

    expect(events.map((event) => event.type)).toEqual([
      'auth-check-started',
      'auth-connected',
      'batch-started',
      'thread-started',
      'thread-finished',
      'thread-started',
      'thread-finished',
      'thread-started',
      'thread-finished',
      'batch-completed',
    ]);
    const completed = events.at(-1);
    expect(completed).toMatchObject({ type: 'batch-completed', cancelled: false });
  });

  it('clamps the pacing into the inclusive 500–1500 ms range', () => {
    expect(bulkDelayMs(() => 0)).toBe(500);
    expect(bulkDelayMs(() => 0.5)).toBe(1000);
    expect(bulkDelayMs(() => 1)).toBe(BULK_DELAY_MAX_MS);
    expect(bulkDelayMs(() => Number.NaN)).toBe(BULK_DELAY_MIN_MS);
  });

  it('uses since-last-sync by default and accepts an explicit scope', async () => {
    const harness = makeHarness();
    await completionOf(startBulkSync({ threadIds: ['2-a'], deps: harness.deps }));
    expect(harness.sends[0]!.scope).toBe('since-last-sync');

    const scoped = makeHarness();
    await completionOf(
      startBulkSync({ threadIds: ['2-a'], scope: 'last-week', deps: scoped.deps }),
    );
    expect(scoped.sends[0]!.scope).toBe('last-week');
  });
});

describe('bulk sync failures and skips', () => {
  it('continues after a thread timeout and records only that failure', async () => {
    const harness = makeHarness({
      awaitThread: async (threadId) => {
        if (threadId === '2-b') throw new ThreadLoadTimeoutError('2-b', 15_000);
        return {
          root: document.createElement('div'),
          contact: contactFor(threadId),
          group: false,
        };
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b', '2-c'], deps: harness.deps }),
    );

    expect(harness.opens).toEqual(['2-a', '2-b', '2-c']);
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-a',
      'https://www.linkedin.com/in/2-c',
    ]);
    expect(snapshot.results['2-b']).toMatchObject({
      status: 'failed',
      error: { code: 'THREAD_LOAD_TIMEOUT' },
    });
    expect(snapshot.counts).toMatchObject({ total: 3, synced: 2, failed: 1 });
  });

  it('does not sync the previous thread when the URL changes before the roster', async () => {
    document.body.innerHTML = renderConversationList([
      { threadId: '2-b', contactName: 'Grace Hopper' },
    ]);

    const staleThread = () =>
      renderThreadWithGroups(
        [
          {
            header: 'Today',
            rows: [
              {
                text: 'hello from Ada',
                sender: 'contact',
                time: '10:00 AM',
                datetime: '2026-08-14T10:00:00Z',
              },
            ],
          },
        ],
        {
          contactName: 'Ada Lovelace',
          contactHref: 'https://www.linkedin.com/in/ada-lovelace',
        },
      );
    const freshThread = () =>
      renderThreadWithGroups(
        [
          {
            header: 'Today',
            rows: [
              {
                text: 'hello from Grace',
                sender: 'contact',
                time: '10:00 AM',
                datetime: '2026-08-14T10:00:00Z',
              },
            ],
          },
        ],
        {
          contactName: 'Grace Hopper',
          contactHref: 'https://www.linkedin.com/in/grace-hopper',
        },
      );

    let sentContact = '';
    const harness = makeHarness({
      captureThreadIdentity,
      openThread: async () => {
        document.body.innerHTML = staleThread();
        setDocumentUrl('https://www.linkedin.com/messaging/thread/2-b/');
      },
      awaitThread: (threadId, expectedIdentity) =>
        waitForThreadReady(threadId, {
          expectedIdentity,
          timeoutMs: 1_000,
          pollIntervalMs: 100,
        }),
      syncConversation: async (args) => {
        sentContact = args.contact.contactUrl;
        return { status: 'synced', messageCount: 1, watermarkAdvanced: true };
      },
    });

    const completion = completionOf(
      startBulkSync({ threadIds: ['2-b'], deps: harness.deps }),
    );
    await vi.advanceTimersByTimeAsync(300);
    expect(sentContact).toBe('');

    document.body.innerHTML = freshThread();
    await vi.advanceTimersByTimeAsync(100);
    const snapshot = await completion;

    expect(sentContact).toBe('https://www.linkedin.com/in/grace-hopper');
    expect(snapshot.results['2-b']).toMatchObject({ status: 'synced' });
  });

  it('fails with THREAD_IDENTITY_MISMATCH without sending when the roster never changes', async () => {
    document.body.innerHTML = renderConversationList([
      { threadId: '2-b', contactName: 'Grace Hopper' },
    ]);
    const send = vi.fn(async () => ({
      status: 'synced' as const,
      messageCount: 1,
      watermarkAdvanced: true,
    }));

    const harness = makeHarness({
      captureThreadIdentity,
      openThread: async () => {
        document.body.innerHTML = renderThreadWithGroups(
          [
            {
              header: 'Today',
              rows: [
                {
                  text: 'hello from Ada',
                  sender: 'contact',
                  time: '10:00 AM',
                  datetime: '2026-08-14T10:00:00Z',
                },
              ],
            },
          ],
          {
            contactName: 'Ada Lovelace',
            contactHref: 'https://www.linkedin.com/in/ada-lovelace',
          },
        );
        setDocumentUrl('https://www.linkedin.com/messaging/thread/2-b/');
      },
      awaitThread: (threadId, expectedIdentity) =>
        waitForThreadReady(threadId, {
          expectedIdentity,
          timeoutMs: 300,
          pollIntervalMs: 100,
        }),
      syncConversation: send,
    });

    const completion = completionOf(
      startBulkSync({ threadIds: ['2-b'], deps: harness.deps }),
    );
    await vi.advanceTimersByTimeAsync(400);
    const snapshot = await completion;

    expect(send).not.toHaveBeenCalled();
    expect(snapshot.results['2-b']).toMatchObject({
      status: 'failed',
      error: { code: 'THREAD_IDENTITY_MISMATCH' },
    });
  });

  it('skips group threads without reading a watermark or sending', async () => {
    const harness = makeHarness({
      awaitThread: async (threadId) => ({
        root: document.createElement('div'),
        contact: threadId === '2-group' ? null : contactFor(threadId),
        group: threadId === '2-group',
      }),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-group', '2-a'], deps: harness.deps }),
    );

    expect(snapshot.results['2-group']).toEqual({
      status: 'skipped',
      reason: 'group-thread',
    });
    expect(harness.readWatermarks).not.toContain('https://www.linkedin.com/in/2-group');
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-a',
    ]);
  });

  it('fails a thread with missing contact metadata and continues the batch', async () => {
    const harness = makeHarness({
      awaitThread: async (threadId) => ({
        root: document.createElement('div'),
        contact: threadId === '2-nocontact' ? null : contactFor(threadId),
        group: false,
      }),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-nocontact', '2-a'], deps: harness.deps }),
    );

    expect(snapshot.results['2-nocontact']).toMatchObject({
      status: 'failed',
      error: { code: 'CONTACT_DETECTION_FAILED', retryable: true },
    });
    expect(harness.readWatermarks).not.toContain(
      'https://www.linkedin.com/in/2-nocontact',
    );
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-a',
    ]);
    expect(snapshot.counts).toMatchObject({ total: 2, synced: 1, failed: 1 });
  });

  it('fails a thread when its watermark cannot be read and continues the batch', async () => {
    const harness = makeHarness({
      readWatermark: async (contactUrl) => {
        harness.readWatermarks.push(contactUrl);
        if (contactUrl.endsWith('/2-a')) throw new Error('storage unavailable');
        return null;
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b'], deps: harness.deps }),
    );

    expect(snapshot.results['2-a']).toMatchObject({
      status: 'failed',
      error: { code: 'WATERMARK_READ_FAILED', retryable: true },
    });
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-b',
    ]);
    expect(snapshot.counts).toMatchObject({ total: 2, synced: 1, failed: 1 });
  });

  it('skips a thread with no messages after watermark filtering', async () => {
    const harness = makeHarness({
      extractHistory: async () => history([]),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-empty'], deps: harness.deps }),
    );

    expect(snapshot.results['2-empty']).toEqual({
      status: 'skipped',
      reason: 'no-new-messages',
    });
    expect(harness.sends).toHaveLength(0);
  });

  it('filters each thread with its own watermark', async () => {
    const harness = makeHarness({
      readWatermark: async (contactUrl) => {
        harness.readWatermarks.push(contactUrl);
        return contactUrl.endsWith('/2-a')
          ? { fingerprint: FINGERPRINT_A, syncedAtEpochMs: 500 }
          : { fingerprint: FINGERPRINT_B, syncedAtEpochMs: 500 };
      },
      extractHistory: async (_root, contact) =>
        history(
          contact.contactUrl.endsWith('/2-a')
            ? [
                message('old a', FINGERPRINT_A, 1_000),
                message('new a', FINGERPRINT_B, 2_000),
              ]
            : [message('old b', FINGERPRINT_B, 1_000)],
        ),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b'], deps: harness.deps }),
    );

    expect(harness.readWatermarks).toEqual([
      'https://www.linkedin.com/in/2-a',
      'https://www.linkedin.com/in/2-b',
    ]);
    expect(harness.sends).toHaveLength(1);
    expect(harness.sends[0]!.texts).toEqual(['new a']);
    expect(snapshot.results['2-b']).toEqual({
      status: 'skipped',
      reason: 'no-new-messages',
    });
  });

  it('surfaces truncated history per thread and does not claim a watermark advance', async () => {
    const harness = makeHarness({
      extractHistory: async () =>
        history([message('window only', FINGERPRINT_A)], {
          truncated: true,
          reason: 'cap',
          rounds: 40,
        }),
      syncConversation: async (args) => {
        harness.sends.push({
          contactUrl: args.contact.contactUrl,
          texts: (args.messages ?? []).map((entry) => entry.text),
          scope: args.scope,
          ...(args.historyTruncated ? { historyTruncated: true } : {}),
        });
        return {
          status: 'synced',
          messageCount: args.messages?.length ?? 0,
          watermarkAdvanced: false,
          ...(args.historyTruncated ? { historyTruncated: true } : {}),
          ...(args.truncationReason ? { truncationReason: args.truncationReason } : {}),
        };
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-long'], scope: 'entire-thread', deps: harness.deps }),
    );

    expect(harness.sends).toHaveLength(1);
    expect(harness.sends[0]!.historyTruncated).toBe(true);
    expect(snapshot.results['2-long']).toEqual({
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: false,
      historyTruncated: true,
      truncationReason: 'cap',
    });
  });

  it('leaves a thread not attempted when history loading is cancelled', async () => {
    const harness = makeHarness({
      extractHistory: async () =>
        history([message('partial', FINGERPRINT_A)], {
          truncated: true,
          reason: 'cancelled',
          cancelled: true,
        }),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-long'], deps: harness.deps }),
    );

    expect(harness.sends).toHaveLength(0);
    expect(snapshot.results['2-long']).toEqual({ status: 'not-attempted' });
  });
});

describe('bulk auth preflight', () => {
  it('aborts before opening or sending when Google is disconnected', async () => {
    const events: BulkSyncEvent[] = [];
    subscribeToBulkSyncEvents((event) => events.push(event));
    let checks = 0;
    const harness = makeHarness({
      checkAuthStatus: async () => {
        checks += 1;
        return { connected: false };
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b'], deps: harness.deps }),
    );

    expect(checks).toBe(1);
    expect(harness.opens).toEqual([]);
    expect(harness.sends).toEqual([]);
    expect(harness.readWatermarks).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      'auth-check-started',
      'auth-required',
    ]);
    expect(events[1]).toMatchObject({
      type: 'auth-required',
      stage: 'preflight',
      threadId: null,
      threadIds: ['2-a', '2-b'],
      message: BULK_AUTH_REQUIRED_MESSAGE,
    });
    expect(snapshot.auth).toMatchObject({
      state: 'required',
      stage: 'preflight',
    });
    expect(snapshot.phase).not.toBe('syncing');
    expect(snapshot.counts).toMatchObject({
      synced: 0,
      failed: 0,
      notAttempted: 0,
    });
    expect(isBulkSyncActive()).toBe(false);
  });

  it('does not start when the status check itself fails', async () => {
    const harness = makeHarness({
      checkAuthStatus: async () => {
        throw new Error('background unavailable');
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a'], deps: harness.deps }),
    );

    expect(harness.opens).toEqual([]);
    expect(harness.sends).toEqual([]);
    expect(snapshot.auth).toMatchObject({
      state: 'required',
      stage: 'preflight',
    });
  });

  it('proceeds normally when Google is connected', async () => {
    const events: BulkSyncEvent[] = [];
    subscribeToBulkSyncEvents((event) => events.push(event));
    const harness = makeHarness({
      checkAuthStatus: async () => ({ connected: true, email: 'ada@example.com' }),
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a'], deps: harness.deps }),
    );

    expect(harness.opens).toEqual(['2-a']);
    expect(harness.sends).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual([
      'auth-check-started',
      'auth-connected',
      'batch-started',
      'thread-started',
      'thread-finished',
      'batch-completed',
    ]);
    expect(snapshot.auth).toEqual({
      state: 'connected',
      email: 'ada@example.com',
    });
    expect(snapshot.counts).toMatchObject({ synced: 1 });
  });
});

describe('bulk auth failure during a batch', () => {
  it('stops at the first AUTH_FAILED and marks the rest failed for retry', async () => {
    const events: BulkSyncEvent[] = [];
    subscribeToBulkSyncEvents((event) => events.push(event));
    const harness = makeHarness({
      syncConversation: async (args) => {
        harness.sends.push({
          contactUrl: args.contact.contactUrl,
          texts: (args.messages ?? []).map((entry) => entry.text),
          scope: args.scope,
          allowDraftFallback: args.allowDraftFallback,
        });
        if (args.contact.contactUrl.endsWith('/2-b')) {
          return {
            status: 'failed',
            error: {
              code: 'AUTH_FAILED',
              message: 'Not connected to Google.',
              retryable: true,
            },
          };
        }
        return { status: 'synced', messageCount: 1, watermarkAdvanced: true };
      },
    });

    const snapshot = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b', '2-c'], deps: harness.deps }),
    );

    // 2-c is never opened: the batch stops at the in-flight auth failure.
    expect(harness.opens).toEqual(['2-a', '2-b']);
    expect(harness.sends).toHaveLength(2);
    // Bulk sends never request the Gmail compose fallback, so one auth
    // failure cannot open a tab per thread.
    expect(
      harness.sends.every((send) => send.allowDraftFallback === false),
    ).toBe(true);
    expect(snapshot.results['2-a']).toMatchObject({ status: 'synced' });
    expect(snapshot.results['2-b']).toMatchObject({
      status: 'failed',
      error: { code: 'AUTH_FAILED' },
    });
    expect(snapshot.results['2-c']).toMatchObject({
      status: 'failed',
      error: { code: 'AUTH_FAILED' },
    });
    expect(snapshot.counts).toMatchObject({
      total: 3,
      synced: 1,
      failed: 2,
      notAttempted: 0,
    });
    expect(snapshot.auth).toMatchObject({
      state: 'required',
      stage: 'mid-batch',
    });
    expect(snapshot.phase).toBe('complete');
    const authEvent = events.find((event) => event.type === 'auth-required');
    expect(authEvent).toMatchObject({
      type: 'auth-required',
      stage: 'mid-batch',
      threadId: '2-b',
      threadIds: ['2-a', '2-b', '2-c'],
      message: BULK_AUTH_LOST_MESSAGE,
    });
    expect(isBulkSyncActive()).toBe(false);
  });

  it('retries only the affected threads after reconnecting', async () => {
    let connected = true;
    let tokenExpired = true;
    const harness = makeHarness({
      checkAuthStatus: async () => ({ connected }),
      syncConversation: async (args) => {
        harness.sends.push({
          contactUrl: args.contact.contactUrl,
          texts: (args.messages ?? []).map((entry) => entry.text),
          scope: args.scope,
          allowDraftFallback: args.allowDraftFallback,
        });
        if (tokenExpired && args.contact.contactUrl.endsWith('/2-b')) {
          return {
            status: 'failed',
            error: {
              code: 'AUTH_FAILED',
              message: 'Not connected to Google.',
              retryable: true,
            },
          };
        }
        return { status: 'synced', messageCount: 1, watermarkAdvanced: true };
      },
    });

    const first = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b', '2-c'], deps: harness.deps }),
    );
    expect(first.counts).toMatchObject({ synced: 1, failed: 2 });
    expect(first.auth).toMatchObject({ state: 'required', stage: 'mid-batch' });

    harness.opens.length = 0;
    harness.sends.length = 0;
    tokenExpired = false;

    const retry = await completionOf(retryFailedBulkSync({ deps: harness.deps }));

    expect(harness.opens).toEqual(['2-b', '2-c']);
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-b',
      'https://www.linkedin.com/in/2-c',
    ]);
    expect(retry.counts).toMatchObject({ total: 2, synced: 2, failed: 0 });
    expect(retry.auth).toMatchObject({ state: 'connected' });
  });
});

describe('bulk sync cancellation and retry', () => {
  it('lets the in-flight thread finish and marks the rest not attempted', async () => {
    let resolveFirst!: (outcome: SyncOutcome) => void;
    const harness = makeHarness({
      syncConversation: async (args) => {
        harness.sends.push({
          contactUrl: args.contact.contactUrl,
          texts: (args.messages ?? []).map((entry) => entry.text),
          scope: args.scope,
        });
        return new Promise<SyncOutcome>((resolve) => {
          resolveFirst = resolve;
        });
      },
    });

    const completion = completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b', '2-c'], deps: harness.deps }),
    );
    await flushMicrotasks();
    expect(harness.opens).toEqual(['2-a']);

    expect(cancelBulkSync()).toBe(true);
    expect(getBulkSessionState().phase).toBe('cancelling');

    resolveFirst({ status: 'synced', messageCount: 1, watermarkAdvanced: true });
    const snapshot = await completion;

    expect(harness.opens).toEqual(['2-a']);
    expect(harness.sends).toHaveLength(1);
    expect(snapshot.results['2-a']).toEqual({
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: true,
    });
    expect(snapshot.results['2-b']).toEqual({ status: 'not-attempted' });
    expect(snapshot.results['2-c']).toEqual({ status: 'not-attempted' });
    expect(snapshot.counts).toMatchObject({
      total: 3,
      synced: 1,
      notAttempted: 2,
    });
    expect(snapshot.phase).toBe('complete');
  });

  it('retries only failed thread ids', async () => {
    let failA = true;
    const harness = makeHarness({
      syncConversation: async (args) => {
        harness.sends.push({
          contactUrl: args.contact.contactUrl,
          texts: (args.messages ?? []).map((entry) => entry.text),
          scope: args.scope,
        });
        if (failA && args.contact.contactUrl.endsWith('/2-a')) {
          return {
            status: 'failed',
            error: { code: 'SEND_FAILED', message: 'nope', retryable: true },
          };
        }
        return { status: 'synced', messageCount: 1, watermarkAdvanced: true };
      },
    });

    const first = await completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b'], deps: harness.deps }),
    );
    expect(first.counts).toMatchObject({ failed: 1, synced: 1 });
    expect(first.results['2-a']).toMatchObject({ status: 'failed' });

    harness.opens.length = 0;
    harness.sends.length = 0;
    failA = false;

    const retry = await completionOf(retryFailedBulkSync({ deps: harness.deps }));

    expect(harness.opens).toEqual(['2-a']);
    expect(harness.sends.map((send) => send.contactUrl)).toEqual([
      'https://www.linkedin.com/in/2-a',
    ]);
    expect(retry.counts).toMatchObject({ total: 1, synced: 1 });
  });

  it('does not retry when there are no failed threads', async () => {
    const harness = makeHarness();
    await completionOf(startBulkSync({ threadIds: ['2-a'], deps: harness.deps }));

    const retry = retryFailedBulkSync({ deps: harness.deps });
    expect(retry).toEqual({ started: false, reason: 'no-failed-threads' });
  });
});

describe('bulk sync concurrency guards', () => {
  it('refuses to start a batch while a manual sync is in flight', () => {
    expect(beginSingleThreadSync()).toBe(true);
    const result = startBulkSync({ threadIds: ['2-a'], deps: makeHarness().deps });
    expect(result).toEqual({ started: false, reason: 'single-thread-active' });
    endSingleThreadSync();
  });

  it('refuses a second batch and manual syncs while a batch owns the lock', async () => {
    let resolveSend!: (outcome: SyncOutcome) => void;
    const harness = makeHarness({
      syncConversation: async () =>
        new Promise<SyncOutcome>((resolve) => {
          resolveSend = resolve;
        }),
    });

    const completion = completionOf(
      startBulkSync({ threadIds: ['2-a', '2-b'], deps: harness.deps }),
    );
    await flushMicrotasks();

    expect(isBulkSyncActive()).toBe(true);
    expect(isSingleThreadSyncActive()).toBe(false);
    expect(beginSingleThreadSync()).toBe(false);
    expect(startBulkSync({ threadIds: ['2-c'], deps: harness.deps })).toEqual({
      started: false,
      reason: 'running',
    });

    cancelBulkSync();
    resolveSend({ status: 'synced', messageCount: 1, watermarkAdvanced: true });
    await completion;

    expect(isBulkSyncActive()).toBe(false);
    expect(beginSingleThreadSync()).toBe(true);
    endSingleThreadSync();
  });

  it('exposes a complete snapshot for the progress UI', async () => {
    const harness = makeHarness();
    await completionOf(startBulkSync({ threadIds: ['2-a'], deps: harness.deps }));

    const snapshot = getBulkSyncStateSnapshot();
    expect(snapshot.phase).toBe('complete');
    expect(snapshot.counts.total).toBe(1);
    expect(snapshot.results['2-a']).toMatchObject({ status: 'synced' });
  });
});
