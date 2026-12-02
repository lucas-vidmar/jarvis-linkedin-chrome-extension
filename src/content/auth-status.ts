import type {
  AppError,
  AuthStatusResult,
  ConnectResult,
  PopupRequest,
  PopupReply,
  RequestData,
} from '@/shared/messages';
import { TimeoutError, withTimeout } from '@/content/with-timeout';

/**
 * Content-script client for the existing background auth requests.
 *
 * Bulk sync needs a non-interactive status check before it starts and an
 * explicit connect action when Google is disconnected. The popup keeps owning
 * its own connect/disconnect flow; this module only reuses the same messages.
 */

export const AUTH_STATUS_TIMEOUT_MS = 5_000;
export const CONNECT_GOOGLE_TIMEOUT_MS = 60_000;

function authError(message: string, retryable = true): AppError {
  return { code: 'AUTH_FAILED', message, retryable };
}

function unexpectedReply(): AppError {
  return authError('Unexpected reply while checking Google sign-in. Try again.');
}

function timeoutError(timeoutMs: number): AppError {
  return authError('Google sign-in check timed out. Try again.');
}

async function sendRequest<T extends PopupRequest>(
  message: T,
  timeoutMs: number,
): Promise<RequestData<T['type']>> {
  let reply: PopupReply<T['type']>;
  try {
    reply = (await withTimeout(
      chrome.runtime.sendMessage(message) as Promise<PopupReply<T['type']>>,
      timeoutMs,
    )) as PopupReply<T['type']>;
  } catch (error) {
    throw error instanceof TimeoutError
      ? timeoutError(timeoutMs)
      : authError('Could not reach the extension background. Try again.');
  }

  if (
    !reply ||
    reply.type !== message.type ||
    reply.requestId !== message.requestId
  ) {
    throw unexpectedReply();
  }
  if (!reply.ok) {
    throw reply.error ?? authError('Google sign-in could not be completed. Try again.');
  }
  return (reply as { ok: true; data: RequestData<T['type']> }).data;
}

/** Non-interactive `GET_AUTH_STATUS`; throws when the background cannot answer. */
export async function getAuthStatus(): Promise<AuthStatusResult> {
  const requestId = crypto.randomUUID();
  const data = await sendRequest(
    { type: 'GET_AUTH_STATUS', requestId },
    AUTH_STATUS_TIMEOUT_MS,
  );
  if (
    !data ||
    typeof data.connected !== 'boolean' ||
    (data.email !== undefined && typeof data.email !== 'string')
  ) {
    throw unexpectedReply();
  }
  return data.email
    ? { connected: data.connected, email: data.email }
    : { connected: data.connected };
}

/** Interactive `CONNECT_GOOGLE`, used by the bulk auth prompt. */
export async function connectGoogle(): Promise<ConnectResult> {
  const requestId = crypto.randomUUID();
  const data = await sendRequest(
    { type: 'CONNECT_GOOGLE', requestId },
    CONNECT_GOOGLE_TIMEOUT_MS,
  );
  if (!data || data.connected !== true) {
    throw authError('Google sign-in could not be completed. Please try again.');
  }
  return data;
}
