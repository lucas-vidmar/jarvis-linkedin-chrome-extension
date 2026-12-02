import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectGoogle, getAuthStatus } from '@/content/auth-status';

type Handler = (request: {
  type: string;
  requestId: string;
}) => unknown;

function installChrome(handler: Handler): ReturnType<typeof vi.fn> {
  const sendMessage = vi.fn(async (request: { type: string; requestId: string }) =>
    handler(request),
  );
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { sendMessage },
  };
  return sendMessage;
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome;
});

describe('getAuthStatus', () => {
  it('returns a connected status with the account email', async () => {
    const sendMessage = installChrome((request) => ({
      type: 'GET_AUTH_STATUS',
      requestId: request.requestId,
      ok: true,
      data: { connected: true, email: 'ada@example.com' },
    }));

    await expect(getAuthStatus()).resolves.toEqual({
      connected: true,
      email: 'ada@example.com',
    });
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'GET_AUTH_STATUS',
      requestId: expect.any(String),
    });
  });

  it('returns a disconnected status without inventing an email', async () => {
    installChrome((request) => ({
      type: 'GET_AUTH_STATUS',
      requestId: request.requestId,
      ok: true,
      data: { connected: false, email: '' },
    }));

    await expect(getAuthStatus()).resolves.toEqual({ connected: false });
  });

  it('throws when the background reports an error', async () => {
    installChrome((request) => ({
      type: 'GET_AUTH_STATUS',
      requestId: request.requestId,
      ok: false,
      error: { code: 'AUTH_FAILED', message: 'nope', retryable: true },
    }));

    await expect(getAuthStatus()).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      message: 'nope',
    });
  });

  it('throws on a mismatched or malformed reply', async () => {
    installChrome((request) => ({
      type: 'GET_AUTH_STATUS',
      requestId: `${request.requestId}-other`,
      ok: true,
      data: { connected: true },
    }));
    await expect(getAuthStatus()).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    installChrome((request) => ({
      type: 'GET_AUTH_STATUS',
      requestId: request.requestId,
      ok: true,
      data: { connected: 'yes' },
    }));
    await expect(getAuthStatus()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('throws when messaging the background fails', async () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        sendMessage: vi.fn(async () => {
          throw new Error('no background');
        }),
      },
    };

    await expect(getAuthStatus()).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      retryable: true,
    });
  });
});

describe('connectGoogle', () => {
  it('returns the connect result', async () => {
    installChrome((request) => ({
      type: 'CONNECT_GOOGLE',
      requestId: request.requestId,
      ok: true,
      data: { connected: true },
    }));

    await expect(connectGoogle()).resolves.toEqual({ connected: true });
  });

  it('surfaces background sign-in failures', async () => {
    installChrome((request) => ({
      type: 'CONNECT_GOOGLE',
      requestId: request.requestId,
      ok: false,
      error: { code: 'AUTH_FAILED', message: 'cancelled', retryable: true },
    }));

    await expect(connectGoogle()).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      message: 'cancelled',
    });
  });

  it('rejects a reply that does not confirm the connection', async () => {
    installChrome((request) => ({
      type: 'CONNECT_GOOGLE',
      requestId: request.requestId,
      ok: true,
      data: { connected: false },
    }));

    await expect(connectGoogle()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
});
