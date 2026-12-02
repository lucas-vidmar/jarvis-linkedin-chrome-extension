// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  syncConversation,
  type SyncConversationArgs,
} from '@/content/sync-conversation';
import {
  CONTACT_NAME,
  CONTACT_URL,
  renderThreadWithGroups,
  resetDom,
} from '@/content/test-fixtures/linkedin-dom';
import type { WatermarkValue } from '@/shared/watermark';
import type { AppError, SendSyncEmailResult } from '@/shared/messages';
import { extractMessages } from '@/content/extract-messages';
import type { ComposerMessage } from '@/shared/composer';

const CONTACT = { contactName: CONTACT_NAME, contactUrl: CONTACT_URL };
const MESSAGE_TIME = '2026-08-14T10:00:00Z';
const MESSAGE_TIME_MS = Date.parse(MESSAGE_TIME);

function rect(top: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 0,
    bottom: top,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function mountThread(): HTMLElement {
  document.body.innerHTML = renderThreadWithGroups([
    {
      header: 'Today',
      rows: [
        {
          text: 'hello from Ada',
          sender: 'contact',
          time: '10:00 AM',
          datetime: MESSAGE_TIME,
        },
      ],
    },
  ]);
  const root = document.querySelector<HTMLElement>('.msg-thread');
  if (!root) throw new Error('fixture did not render a thread root');
  return root;
}

interface ChromeResponses {
  watermark?: WatermarkValue | null;
  send?: { ok: true; data: SendSyncEmailResult } | { ok: false; error: AppError };
  draft?: { opened: boolean };
  draftError?: AppError;
}

function installChrome(responses: ChromeResponses = {}): ReturnType<typeof vi.fn> {
  const sendMessage = vi.fn(async (request: { type: string; requestId: string }) => {
    switch (request.type) {
      case 'READ_WATERMARK':
        return {
          type: 'READ_WATERMARK',
          requestId: request.requestId,
          ok: true,
          data: { watermark: responses.watermark ?? null },
        };
      case 'GET_SYNC_RECIPIENT':
        return {
          type: 'GET_SYNC_RECIPIENT',
          requestId: request.requestId,
          ok: true,
          data: { recipient: 'jarvis@example.com', isDefault: false },
        };
      case 'SEND_SYNC_EMAIL': {
        const send = responses.send ?? {
          ok: true,
          data: { messageId: 'message-1', watermarkAdvanced: true },
        };
        return send.ok
          ? {
              type: 'SEND_SYNC_EMAIL',
              requestId: request.requestId,
              ok: true,
              data: send.data,
            }
          : {
              type: 'SEND_SYNC_EMAIL',
              requestId: request.requestId,
              ok: false,
              error: send.error,
            };
      }
      case 'OPEN_DRAFT_FALLBACK':
        return responses.draftError
          ? {
              type: 'OPEN_DRAFT_FALLBACK',
              requestId: request.requestId,
              ok: false,
              error: responses.draftError,
            }
          : {
              type: 'OPEN_DRAFT_FALLBACK',
              requestId: request.requestId,
              ok: true,
              data: responses.draft ?? { opened: true },
            };
      default:
        throw new Error(`unexpected request: ${request.type}`);
    }
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { sendMessage },
  };
  return sendMessage;
}

async function extractForTest(root: HTMLElement): Promise<ComposerMessage[]> {
  return extractMessages(root, CONTACT, new Date('2026-08-14T12:00:00Z'));
}

function args(root: HTMLElement, overrides: Partial<SyncConversationArgs> = {}): SyncConversationArgs {
  return {
    threadRoot: root,
    contact: CONTACT,
    scope: 'entire-thread',
    now: new Date('2026-08-14T12:00:00Z'),
    ...overrides,
  };
}

function calls(sendMessage: ReturnType<typeof vi.fn>, type: string): unknown[] {
  return sendMessage.mock.calls
    .map((call) => call[0] as { type: string })
    .filter((request) => request.type === type);
}

describe('syncConversation', () => {
  beforeEach(() => {
    resetDom();
  });

  afterEach(() => {
    resetDom();
  });

  it('composes and sends a conversation, returning a synced outcome', async () => {
    const root = mountThread();
    const sendMessage = installChrome();

    const outcome = await syncConversation(args(root));

    expect(outcome).toEqual({
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: true,
    });

    const sends = calls(sendMessage, 'SEND_SYNC_EMAIL') as Array<{
      contactUrl: string;
      envelope: {
        to: string;
        subject: string;
        body: string;
        lastMessageFingerprint: string | null;
        lastMessageTimestampMs: number | null;
      };
    }>;
    expect(sends).toHaveLength(1);
    expect(sends[0]!.contactUrl).toBe(CONTACT_URL);
    expect(sends[0]!.envelope.to).toBe('jarvis@example.com');
    expect(sends[0]!.envelope.subject).toBe(`LinkedIn sync: ${CONTACT_NAME}`);
    expect(sends[0]!.envelope.body).toContain('hello from Ada');
    expect(sends[0]!.envelope.lastMessageTimestampMs).toBe(MESSAGE_TIME_MS);
    expect(sends[0]!.envelope.lastMessageFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('scrolls a long thread and sends the older window in the single-thread flow', async () => {
    document.body.innerHTML = renderThreadWithGroups([
      {
        header: 'Today',
        rows: [
          {
            text: 'newest',
            datetime: '2026-08-14T10:00:00Z',
            sender: 'contact',
          },
        ],
      },
    ]);
    const root = document.querySelector<HTMLElement>('.msg-thread')!;
    const list = document.querySelector<HTMLElement>('.msg-s-message-list')!;
    list.style.overflowY = 'auto';
    let scrollTop = 0;
    Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(list, 'scrollHeight', {
      configurable: true,
      get: () => (scrollTop === 0 ? 1200 : 1200),
    });
    Object.defineProperty(list, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    list.querySelector<HTMLElement>('.msg-s-message-list__event')!.getBoundingClientRect =
      () => rect(40);

    let loaded = false;
    list.addEventListener('scroll', () => {
      if (loaded) {
        list.querySelector<HTMLElement>('.msg-s-message-list__event')!.getBoundingClientRect =
          () => rect(0);
        return;
      }
      loaded = true;
      const older = document.createElement('div');
      older.className = 'msg-s-message-list__event';
      older.innerHTML = `<div class="msg-s-event-listitem msg-s-event-listitem--other">
        <p class="msg-s-event-listitem__body">oldest</p>
        <time class="msg-s-message-group__timestamp" datetime="2026-08-01T10:00:00Z">10:00 AM</time>
      </div>`;
      older.getBoundingClientRect = () => rect(0);
      list.prepend(older);
    });

    const sendMessage = installChrome();

    const outcome = await syncConversation(args(root, { scope: 'entire-thread' }));

    expect(outcome.status).toBe('synced');
    if (outcome.status !== 'synced') throw new Error('expected a synced outcome');
    expect(outcome.historyTruncated).toBeUndefined();
    const sends = calls(sendMessage, 'SEND_SYNC_EMAIL') as Array<{
      envelope: { body: string };
    }>;
    expect(sends[0]!.envelope.body).toContain('oldest');
    expect(sends[0]!.envelope.body).toContain('newest');
    expect(sends[0]!.envelope.body.match(/newest/g)).toHaveLength(1);
  });

  it('marks a partial-history sync and forwards the flag to the background', async () => {
    const root = mountThread();
    const sendMessage = installChrome();
    const messages = await extractForTest(root);

    const outcome = await syncConversation(
      args(root, {
        messages,
        historyTruncated: true,
        truncationReason: 'cap',
      }),
    );

    expect(outcome).toMatchObject({
      status: 'synced',
      historyTruncated: true,
      truncationReason: 'cap',
    });
    const sends = calls(sendMessage, 'SEND_SYNC_EMAIL') as Array<{
      envelope: { historyTruncated?: boolean };
    }>;
    expect(sends[0]!.envelope.historyTruncated).toBe(true);
  });

  it('keeps advancing the watermark for a truncated since-last-sync send', async () => {
    document.body.innerHTML = renderThreadWithGroups([
      {
        header: 'Today',
        rows: [
          {
            text: 'new since the last sync',
            datetime: '2026-08-14T10:00:00Z',
            sender: 'contact',
          },
        ],
      },
    ]);
    const root = document.querySelector<HTMLElement>('.msg-thread')!;
    const list = document.querySelector<HTMLElement>('.msg-s-message-list')!;
    list.style.overflowY = 'auto';
    Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(list, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(list, 'scrollTop', { value: 0, configurable: true });
    list.querySelector<HTMLElement>('.msg-s-message-list__event')!.getBoundingClientRect =
      () => rect(40);

    const sendMessage = installChrome();

    const outcome = await syncConversation(
      args(root, { scope: 'since-last-sync' }),
    );

    expect(outcome).toMatchObject({
      status: 'synced',
      watermarkAdvanced: true,
      historyTruncated: true,
    });
    const sends = calls(sendMessage, 'SEND_SYNC_EMAIL') as Array<{
      envelope: { historyTruncated?: boolean };
    }>;
    // The boundary logic owns since-last-sync completeness; the envelope must
    // not tell the background to suppress the watermark.
    expect(sends[0]!.envelope.historyTruncated).toBeUndefined();
  });

  it('reports no new messages without sending', async () => {
    const root = mountThread();
    const sendMessage = installChrome({
      watermark: {
        fingerprint: 'a'.repeat(64),
        syncedAtEpochMs: MESSAGE_TIME_MS,
        lastMessageTimestampMs: MESSAGE_TIME_MS,
      },
    });

    const outcome = await syncConversation(
      args(root, { scope: 'since-last-sync' }),
    );

    expect(outcome).toEqual({ status: 'skipped', reason: 'no-new-messages' });
    expect(calls(sendMessage, 'SEND_SYNC_EMAIL')).toHaveLength(0);
  });

  it('returns a failed outcome with the composed envelope for send failures', async () => {
    const root = mountThread();
    installChrome({
      send: {
        ok: false,
        error: { code: 'SEND_FAILED', message: 'Gmail rejected it.', retryable: true },
      },
    });

    const outcome = await syncConversation(args(root));

    expect(outcome.status).toBe('failed');
    if (outcome.status !== 'failed') throw new Error('expected failure');
    expect(outcome.error).toMatchObject({
      code: 'SEND_FAILED',
      message: 'Gmail rejected it.',
    });
    expect(outcome.envelope?.subject).toBe(`LinkedIn sync: ${CONTACT_NAME}`);
    expect(outcome.draftFallback).toBeUndefined();
  });

  it('returns AUTH_FAILED without opening the draft when the fallback is suppressed', async () => {
    const root = mountThread();
    const sendMessage = installChrome({
      send: {
        ok: false,
        error: { code: 'AUTH_FAILED', message: 'Not connected.', retryable: true },
      },
    });

    const outcome = await syncConversation(args(root, { allowDraftFallback: false }));

    expect(outcome.status).toBe('failed');
    if (outcome.status !== 'failed') throw new Error('expected failure');
    expect(outcome.error.code).toBe('AUTH_FAILED');
    expect(outcome.draftFallback).toBeUndefined();
    expect(calls(sendMessage, 'OPEN_DRAFT_FALLBACK')).toHaveLength(0);
  });

  it('opens the Gmail compose fallback on auth failure by default', async () => {
    const root = mountThread();
    const sendMessage = installChrome({
      send: {
        ok: false,
        error: { code: 'AUTH_FAILED', message: 'Not connected.', retryable: true },
      },
    });

    const outcome = await syncConversation(args(root));

    expect(outcome.status).toBe('failed');
    if (outcome.status !== 'failed') throw new Error('expected failure');
    expect(outcome.error.code).toBe('AUTH_FAILED');
    expect(outcome.draftFallback).toBe('opened');
    expect(calls(sendMessage, 'OPEN_DRAFT_FALLBACK')).toHaveLength(1);
  });

  it('keeps watermark write failures distinct from send failures', async () => {
    const root = mountThread();
    installChrome({
      send: {
        ok: true,
        data: {
          messageId: 'message-1',
          watermarkAdvanced: false,
          watermarkError: {
            code: 'STORAGE_FAILED',
            message: 'Could not save sync progress.',
            retryable: true,
          },
        },
      },
    });

    const outcome = await syncConversation(args(root));

    expect(outcome).toEqual({
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: false,
      watermarkError: {
        code: 'STORAGE_FAILED',
        message: 'Could not save sync progress.',
        retryable: true,
      },
    });
  });
});
