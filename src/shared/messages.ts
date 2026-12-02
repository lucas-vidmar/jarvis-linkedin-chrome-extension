export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

import type { JarvisEnvelope } from '@/shared/composer';
import type { ScopeId } from '@/shared/scopes';
import type { WatermarkValue } from '@/shared/watermark';

export type RequestType =
  | 'GET_AUTH_STATUS'
  | 'CONNECT_GOOGLE'
  | 'DISCONNECT_GOOGLE'
  | 'SEND_SYNC_EMAIL'
  | 'OPEN_DRAFT_FALLBACK'
  | 'CONFIRM_DRAFT_SENT'
  | 'READ_WATERMARK'
  | 'LIST_WATERMARKS'
  | 'RESET_WATERMARK'
  | 'GET_SYNC_RECIPIENT'
  | 'SET_SYNC_RECIPIENT';

interface BaseRequest {
  requestId: string;
}

export interface GetAuthStatusRequest extends BaseRequest {
  type: 'GET_AUTH_STATUS';
}

export interface ConnectGoogleRequest extends BaseRequest {
  type: 'CONNECT_GOOGLE';
}

export interface DisconnectGoogleRequest extends BaseRequest {
  type: 'DISCONNECT_GOOGLE';
}

export interface SendSyncEmailRequest extends BaseRequest {
  type: 'SEND_SYNC_EMAIL';
  syncId: string;
  contactUrl: string;
  envelope: JarvisEnvelope;
  /** Scope the email was composed for; decides whether the watermark advances. */
  scope: ScopeId;
}

export interface OpenDraftFallbackRequest extends BaseRequest {
  type: 'OPEN_DRAFT_FALLBACK';
  url: string;
}

export interface ConfirmDraftSentRequest extends BaseRequest {
  type: 'CONFIRM_DRAFT_SENT';
  contactUrl: string;
  syncId: string;
  lastMessageFingerprint: string | null;
  lastMessageTimestampMs: number | null;
  composedAtEpochMs: number;
  /** Scope the draft was composed for; decides whether the watermark advances. */
  scope: ScopeId;
  /** The draft covered only the loaded window of a long thread. */
  historyTruncated?: boolean;
}

export interface ReadWatermarkRequest extends BaseRequest {
  type: 'READ_WATERMARK';
  contactUrl: string;
}

export interface ListWatermarksRequest extends BaseRequest {
  type: 'LIST_WATERMARKS';
}

export interface ResetWatermarkRequest extends BaseRequest {
  type: 'RESET_WATERMARK';
  contactUrl: string;
}

export interface GetSyncRecipientRequest extends BaseRequest {
  type: 'GET_SYNC_RECIPIENT';
}

export interface SetSyncRecipientRequest extends BaseRequest {
  type: 'SET_SYNC_RECIPIENT';
  recipient: string;
}

export interface WatermarkEntry {
  contactUrl: string;
  watermark: WatermarkValue;
}

export type PopupRequest =
  | GetAuthStatusRequest
  | ConnectGoogleRequest
  | DisconnectGoogleRequest
  | SendSyncEmailRequest
  | OpenDraftFallbackRequest
  | ConfirmDraftSentRequest
  | ReadWatermarkRequest
  | ListWatermarksRequest
  | ResetWatermarkRequest
  | GetSyncRecipientRequest
  | SetSyncRecipientRequest;

export interface AuthStatusResult {
  connected: boolean;
  email?: string;
}

export interface ConnectResult {
  connected: boolean;
}

export interface DisconnectResult {
  disconnected: boolean;
}

export interface SendSyncEmailResult {
  messageId: string;
  /**
   * True only when the stored sync point actually moved. False when the scope
   * intentionally keeps its watermark or when the write failed.
   */
  watermarkAdvanced: boolean;
  /**
   * Present when Gmail accepted the message but the new sync point could not
   * be persisted. The caller must not claim that sync progress moved.
   */
  watermarkError?: AppError;
}

export interface OpenDraftFallbackResult {
  opened: boolean;
}

export interface ConfirmDraftSentResult {
  confirmed: boolean;
  /** True only when the stored sync point actually moved. */
  watermarkAdvanced: boolean;
}

export interface ReadWatermarkResult {
  watermark: WatermarkValue | null;
}

export interface ListWatermarksResult {
  watermarks: WatermarkEntry[];
}

export interface ResetWatermarkResult {
  reset: boolean;
}

export interface GetSyncRecipientResult {
  recipient: string;
  isDefault: boolean;
}

export interface SetSyncRecipientResult {
  recipient: string;
}

export type RequestData<T extends RequestType> = T extends 'GET_AUTH_STATUS'
  ? AuthStatusResult
  : T extends 'CONNECT_GOOGLE'
    ? ConnectResult
    : T extends 'DISCONNECT_GOOGLE'
      ? DisconnectResult
      : T extends 'SEND_SYNC_EMAIL'
        ? SendSyncEmailResult
        : T extends 'OPEN_DRAFT_FALLBACK'
          ? OpenDraftFallbackResult
          : T extends 'CONFIRM_DRAFT_SENT'
            ? ConfirmDraftSentResult
            : T extends 'READ_WATERMARK'
              ? ReadWatermarkResult
              : T extends 'LIST_WATERMARKS'
                ? ListWatermarksResult
: T extends 'RESET_WATERMARK'
                ? ResetWatermarkResult
                : T extends 'GET_SYNC_RECIPIENT'
                  ? GetSyncRecipientResult
                  : T extends 'SET_SYNC_RECIPIENT'
                    ? SetSyncRecipientResult
                    : never;

export interface AppError {
  code: string;
  message: string;
  retryable: boolean;
}

export type SyncEmailReply =
  | { type: 'SEND_SYNC_EMAIL'; requestId: string; ok: true; data: SendSyncEmailResult }
  | { type: 'SEND_SYNC_EMAIL'; requestId: string; ok: false; error: AppError };

export type PopupReply<T extends RequestType = RequestType> =
  | { type: T; requestId: string; ok: true; data: RequestData<T> }
  | { type: T; requestId: string; ok: false; error: AppError };
