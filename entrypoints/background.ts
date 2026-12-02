import { defineBackground } from 'wxt/utils/define-background';
import {
  GMAIL_SEND_SCOPE,
  type PopupReply,
  type PopupRequest,
  type SyncEmailReply,
} from '@/shared/messages';
import { advanceWatermarkForScope, listWatermarks, readWatermark, resetWatermark } from '@/background/watermark';
import {
  InvalidRecipientError,
  readRecipient,
  saveRecipient,
} from '@/background/recipient';
import { StorageError, STORAGE_FAILED } from '@/shared/errors';
import { classifyGmailSendError } from '@/shared/gmail-errors';
import { buildRawMessage } from '@/shared/email';
import {
  isAllowedGmailComposeUrl,
  validateSendSyncEmailRequest,
} from '@/background/validation';

const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const GMAIL_SEND_TIMEOUT_MS = 30_000;
const GMAIL_OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GMAIL_OAUTH_REVOKE_TIMEOUT_MS = 5_000;

const inFlightByContact = new Set<string>();
const inFlightSyncIds = new Set<string>();

function authErrorReply(
  type: PopupRequest['type'],
  requestId: string,
  message: string,
): Extract<PopupReply, { ok: false }> {
  return {
    type,
    requestId,
    ok: false,
    error: { code: 'AUTH_FAILED', message, retryable: true },
  };
}

function syncErrorReply(
  requestId: string,
  error: { code: string; message: string; retryable: boolean },
): SyncEmailReply {
  return { type: 'SEND_SYNC_EMAIL', requestId, ok: false, error };
}

function storageFailureReply(error: unknown, fallbackMessage: string) {
  return {
    code: STORAGE_FAILED,
    message: error instanceof StorageError ? error.message : fallbackMessage,
    retryable: true,
  };
}

async function sendSyncEmail(
  message: Extract<PopupRequest, { type: 'SEND_SYNC_EMAIL' }>,
): Promise<SyncEmailReply> {
  const { requestId, syncId, contactUrl, envelope, scope } = message;

  // The content script is untrusted input: reject malformed requests before
  // the Gmail call or the watermark write. Never echo envelope contents back.
  const validation = validateSendSyncEmailRequest(message);
  if (!validation.ok) {
    if (import.meta.env.DEV) {
      console.warn('[jarvis-sync] rejected SEND_SYNC_EMAIL:', validation.reason);
    }
    return syncErrorReply(requestId, {
      code: 'SEND_FAILED',
      message: 'This sync request was invalid. Reload the LinkedIn tab and try again.',
      retryable: false,
    });
  }

  if (inFlightByContact.has(contactUrl)) {
    return syncErrorReply(requestId, {
      code: 'SYNC_IN_PROGRESS',
      message: 'A sync for this conversation is already in progress.',
      retryable: true,
    });
  }

  if (inFlightSyncIds.has(syncId)) {
    return syncErrorReply(requestId, {
      code: 'SEND_IN_PROGRESS',
      message: 'This sync attempt is already in flight.',
      retryable: true,
    });
  }

  const send = async (): Promise<SyncEmailReply> => {
    let token: string;
    try {
      const result = await chrome.identity.getAuthToken({
        interactive: false,
        scopes: [GMAIL_SEND_SCOPE],
      });
      if (!result.token) {
        return syncErrorReply(requestId, {
          code: 'AUTH_FAILED',
          message: 'Not connected to Google. Reconnect in settings to sync.',
          retryable: true,
        });
      }
      token = result.token;
    } catch {
      return syncErrorReply(requestId, {
        code: 'AUTH_FAILED',
        message: 'Not connected to Google. Reconnect in settings to sync.',
        retryable: true,
      });
    }

    inFlightSyncIds.add(syncId);

    try {
      const raw = buildRawMessage(envelope);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), GMAIL_SEND_TIMEOUT_MS);
      let response: Response;
      try {
        response = await fetch(GMAIL_SEND_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ raw }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        const errorBody = await response.text();
        const classification = classifyGmailSendError(response.status, errorBody);
        if (import.meta.env.DEV) {
          console.log(
            '[jarvis-sync] gmail send failed:',
            response.status,
            classification.code,
          );
        }
        if (classification.code === 'AUTH_FAILED') {
          await chrome.identity.removeCachedAuthToken({ token }).catch(() => undefined);
        }
        return syncErrorReply(requestId, classification);
      }

      const data = (await response.json()) as { id?: string };
      if (!data.id) {
        return syncErrorReply(requestId, {
          code: 'SEND_FAILED',
          message: 'Gmail did not return a message id.',
          retryable: false,
        });
      }

      const advance = await advanceWatermarkForScope(
        scope,
        contactUrl,
        envelope.lastMessageFingerprint,
        envelope.composedAtEpochMs,
        envelope.lastMessageTimestampMs,
        { historyTruncated: envelope.historyTruncated === true },
      );

      if (advance.status === 'failed') {
        // Gmail already accepted the message. Report the send as successful
        // but make it explicit that the sync point did not move.
        return {
          type: 'SEND_SYNC_EMAIL',
          requestId,
          ok: true,
          data: {
            messageId: data.id,
            watermarkAdvanced: false,
            watermarkError: {
              code: STORAGE_FAILED,
              message: advance.error.message,
              retryable: true,
            },
          },
        };
      }

      return {
        type: 'SEND_SYNC_EMAIL',
        requestId,
        ok: true,
        data: {
          messageId: data.id,
          watermarkAdvanced: advance.status === 'advanced',
        },
      };
    } finally {
      inFlightSyncIds.delete(syncId);
    }
  };

  const pending = send();
  inFlightByContact.add(contactUrl);
  try {
    return await pending;
  } finally {
    inFlightByContact.delete(contactUrl);
  }
}

async function disconnectGoogle(): Promise<boolean> {
  let token: string | undefined;
  try {
    const result = await chrome.identity.getAuthToken({
      interactive: false,
      scopes: [GMAIL_SEND_SCOPE],
    });
    token = result.token;
  } catch {
    // No cached token — the desired end state already holds. Chrome gives no
    // reliable error signal to distinguish "no cached token" from a transient
    // error, so this is treated as an idempotent success (the same semantic
    // GET_AUTH_STATUS uses for `connected: false`).
    return true;
  }

  if (token) {
    await chrome.identity.removeCachedAuthToken({ token });
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      GMAIL_OAUTH_REVOKE_TIMEOUT_MS,
    );
    try {
      await fetch(GMAIL_OAUTH_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString(),
        signal: controller.signal,
      });
    } catch {
      // Best-effort revocation: the local token is already gone, and a slow or
      // unreachable revoke endpoint must not fail the disconnect.
    } finally {
      clearTimeout(timeout);
    }
  }
  return true;
}

export default defineBackground(() => {
  chrome.runtime.onMessage.addListener(
    (
      message: PopupRequest,
      sender,
      sendResponse: (reply: PopupReply) => void,
    ) => {
      if (sender.id !== chrome.runtime.id) {
        return false;
      }

      const safeReply = (reply: PopupReply): void => {
        try {
          sendResponse(reply);
        } catch {
          // Popup closed before the reply could be delivered; nothing to surface.
        }
      };

      if (message?.type === 'READ_WATERMARK') {
        if (typeof message.contactUrl !== 'string' || message.contactUrl === '') {
          safeReply({
            type: 'READ_WATERMARK',
            requestId: message.requestId,
            ok: true,
            data: { watermark: null },
          });
          return false;
        }
        readWatermark(message.contactUrl)
          .then((watermark) => {
            safeReply({
              type: 'READ_WATERMARK',
              requestId: message.requestId,
              ok: true,
              data: { watermark },
            });
          })
          .catch((error: unknown) => {
            safeReply({
              type: 'READ_WATERMARK',
              requestId: message.requestId,
              ok: false,
              error: storageFailureReply(error, 'Could not read sync progress.'),
            });
          });
        return true;
      }

      if (message?.type === 'LIST_WATERMARKS') {
        listWatermarks()
          .then((watermarks) => {
            safeReply({
              type: 'LIST_WATERMARKS',
              requestId: message.requestId,
              ok: true,
              data: { watermarks },
            });
          })
          .catch((error: unknown) => {
            safeReply({
              type: 'LIST_WATERMARKS',
              requestId: message.requestId,
              ok: false,
              error: storageFailureReply(error, 'Could not load sync history.'),
            });
          });
        return true;
      }

      if (message?.type === 'RESET_WATERMARK') {
        if (typeof message.contactUrl !== 'string' || message.contactUrl === '') {
          safeReply({
            type: 'RESET_WATERMARK',
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'SEND_FAILED',
              message: 'Could not reset sync progress.',
              retryable: true,
            },
          });
          return false;
        }
        resetWatermark(message.contactUrl)
          .then(() => {
            safeReply({
              type: 'RESET_WATERMARK',
              requestId: message.requestId,
              ok: true,
              data: { reset: true },
            });
          })
          .catch((error: unknown) => {
            safeReply({
              type: 'RESET_WATERMARK',
              requestId: message.requestId,
              ok: false,
              error: storageFailureReply(error, 'Could not reset. Try again.'),
            });
          });
        return true;
      }

      if (message?.type === 'GET_SYNC_RECIPIENT') {
        readRecipient()
          .then((state) => {
            safeReply({
              type: 'GET_SYNC_RECIPIENT',
              requestId: message.requestId,
              ok: true,
              data: state,
            });
          })
          .catch((error: unknown) => {
            safeReply({
              type: 'GET_SYNC_RECIPIENT',
              requestId: message.requestId,
              ok: false,
              error: storageFailureReply(error, 'Could not load the sync recipient.'),
            });
          });
        return true;
      }

      if (message?.type === 'SET_SYNC_RECIPIENT') {
        if (typeof message.recipient !== 'string') {
          safeReply({
            type: 'SET_SYNC_RECIPIENT',
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'SEND_FAILED',
              message: 'Could not save the sync recipient.',
              retryable: true,
            },
          });
          return false;
        }
        saveRecipient(message.recipient)
          .then((recipient) => {
            safeReply({
              type: 'SET_SYNC_RECIPIENT',
              requestId: message.requestId,
              ok: true,
              data: { recipient },
            });
          })
          .catch((error: unknown) => {
            const invalid = error instanceof InvalidRecipientError;
            safeReply({
              type: 'SET_SYNC_RECIPIENT',
              requestId: message.requestId,
              ok: false,
              error: invalid
                ? {
                    code: 'INVALID_RECIPIENT',
                    message: 'That email address does not look valid. Try again.',
                    retryable: true,
                  }
                : storageFailureReply(error, 'Could not save the sync recipient.'),
            });
          });
        return true;
      }

      if (!chrome.identity) {
        sendResponse(
          authErrorReply(
            message?.type ?? 'GET_AUTH_STATUS',
            message?.requestId ?? '',
            'Google sign-in could not be completed. The identity permission is missing.',
          ),
        );
        return false;
      }

      if (message?.type === 'GET_AUTH_STATUS') {
        chrome.identity
          .getAuthToken({ interactive: false, scopes: [GMAIL_SEND_SCOPE] })
          .then(async () => {
            let email: string | undefined;
            try {
              const profile = await chrome.identity.getProfileUserInfo();
              email = profile.email || undefined;
            } catch {
              email = undefined;
            }
            safeReply({
              type: 'GET_AUTH_STATUS',
              requestId: message.requestId,
              ok: true,
              data: { connected: true, email },
            });
          })
          .catch(() => {
            safeReply({
              type: 'GET_AUTH_STATUS',
              requestId: message.requestId,
              ok: true,
              data: { connected: false },
            });
          });
        return true;
      }

      if (message?.type === 'DISCONNECT_GOOGLE') {
        disconnectGoogle()
          .then(() => {
            safeReply({
              type: 'DISCONNECT_GOOGLE',
              requestId: message.requestId,
              ok: true,
              data: { disconnected: true },
            });
          })
          .catch(() => {
            safeReply(
              authErrorReply(
                'DISCONNECT_GOOGLE',
                message.requestId,
                'Could not disconnect. Please try again.',
              ),
            );
          });
        return true;
      }

      if (message?.type === 'CONNECT_GOOGLE') {
        chrome.identity
          .getAuthToken({ interactive: true, scopes: [GMAIL_SEND_SCOPE] })
          .then(() => {
            safeReply({
              type: 'CONNECT_GOOGLE',
              requestId: message.requestId,
              ok: true,
              data: { connected: true },
            });
          })
          .catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : '';
            safeReply(
              authErrorReply(
                'CONNECT_GOOGLE',
                message.requestId,
                detail
                  ? `Google sign-in could not be completed. ${detail}`
                  : 'Google sign-in could not be completed. Please try again.',
              ),
            );
          });
        return true;
      }

      if (message?.type === 'SEND_SYNC_EMAIL') {
        sendSyncEmail(message)
          .then((reply) => safeReply(reply))
          .catch(() => {
            safeReply(
              syncErrorReply(message.requestId, {
                code: 'SEND_FAILED',
                message: 'The message could not be sent.',
                retryable: true,
              }),
            );
          });
        return true;
      }

      if (message?.type === 'OPEN_DRAFT_FALLBACK') {
        if (!isAllowedGmailComposeUrl(message.url)) {
          safeReply({
            type: 'OPEN_DRAFT_FALLBACK',
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'SEND_FAILED',
              message: 'Could not open the draft.',
              retryable: false,
            },
          });
          return false;
        }
        chrome.tabs
          .create({ url: message.url })
          .then(() => {
            safeReply({
              type: 'OPEN_DRAFT_FALLBACK',
              requestId: message.requestId,
              ok: true,
              data: { opened: true },
            });
          })
          .catch(() => {
            safeReply({
              type: 'OPEN_DRAFT_FALLBACK',
              requestId: message.requestId,
              ok: false,
              error: {
                code: 'SEND_FAILED',
                message: 'Could not open the draft. Try again.',
                retryable: true,
              },
            });
          });
        return true;
      }

      if (message?.type === 'CONFIRM_DRAFT_SENT') {
        const hasValidFingerprint =
          message.lastMessageFingerprint === null ||
          (typeof message.lastMessageFingerprint === 'string' &&
            /^[0-9a-f]{64}$/.test(message.lastMessageFingerprint));
        const lastMessageTimestampMs = message.lastMessageTimestampMs ?? null;
        const hasValidLastMessageTimestamp =
          lastMessageTimestampMs === null ||
          (typeof lastMessageTimestampMs === 'number' &&
            Number.isFinite(lastMessageTimestampMs));
        const hasValidHistoryTruncated =
          message.historyTruncated === undefined ||
          typeof message.historyTruncated === 'boolean';
        if (
          typeof message.contactUrl !== 'string' ||
          typeof message.syncId !== 'string' ||
          typeof message.composedAtEpochMs !== 'number' ||
          !Number.isFinite(message.composedAtEpochMs) ||
          !hasValidFingerprint ||
          !hasValidLastMessageTimestamp ||
          !hasValidHistoryTruncated
        ) {
          safeReply({
            type: 'CONFIRM_DRAFT_SENT',
            requestId: message.requestId,
            ok: false,
            error: {
              code: 'SEND_FAILED',
              message: 'Could not confirm the draft. Reload the tab and try again.',
              retryable: true,
            },
          });
          return false;
        }
        const replyConfirmed = (watermarkAdvanced: boolean): void => {
          if (import.meta.env.DEV) {
            console.log('[jarvis-sync] draft confirmed sent:', { watermarkAdvanced });
          }
          safeReply({
            type: 'CONFIRM_DRAFT_SENT',
            requestId: message.requestId,
            ok: true,
            data: { confirmed: true, watermarkAdvanced },
          });
        };
        const replyStorageFailure = (): void => {
          safeReply({
            type: 'CONFIRM_DRAFT_SENT',
            requestId: message.requestId,
            ok: false,
            error: {
              code: STORAGE_FAILED,
              message:
                'The draft was sent, but sync progress could not be saved. Reload the tab and try again.',
              retryable: true,
            },
          });
        };
        advanceWatermarkForScope(
          message.scope,
          message.contactUrl,
          message.lastMessageFingerprint,
          message.composedAtEpochMs,
          lastMessageTimestampMs,
          { historyTruncated: message.historyTruncated === true },
        ).then((advance) => {
          if (advance.status === 'failed') {
            if (import.meta.env.DEV) {
              console.warn(
                '[jarvis-sync] draft watermark advance failed:',
                advance.error.message,
              );
            }
            replyStorageFailure();
            return;
          }
          replyConfirmed(advance.status === 'advanced');
        }, replyStorageFailure);
        return true;
      }

      return false;
    },
  );
});
