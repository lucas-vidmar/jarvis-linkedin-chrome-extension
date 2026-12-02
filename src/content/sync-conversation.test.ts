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

const CONTACT = { contactName: CONTACT_NAME, contactUrl: CONTACT_URL };
const MESSAGE_TIME = '2026-08-14T10:00:00Z';
const MESSAGE_TIME_MS = Date.parse(MESSAGE_TIME);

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
