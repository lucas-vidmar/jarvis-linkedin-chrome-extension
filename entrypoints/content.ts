import { defineContentScript } from 'wxt/utils/define-content-script';
import {
  detectConversation,
  findThreadRoot,
  isConversationThread,
  rosterSignature,
  resetSelectorMismatchState,
  resetSelfSlugCache,
  type ContactRef,
  type ConversationDetection,
} from '@/content/detect-conversation';
import {
  hasSyncButton,
  mountSyncButton,
  unmountSyncButton,
} from '@/content/sync-button';
import { countVisibleMessages } from '@/content/message-counter';
import {
  closeScopeDropdown,
  isScopeDropdownOpen,
  openScopeDropdown,
} from '@/content/scope-dropdown';
import { defaultScope, type ScopeId } from '@/shared/scopes';
import { filterMessagesByScope } from '@/shared/scope-filter';
import { setPendingScope, setPendingEnvelope } from '@/content/sync-state';
import { extractMessages } from '@/content/extract-messages';
import {
  enterSelectionMode,
  exitSelectionMode,
  isSelectionModeActive,
} from '@/content/selection-mode';
import { readWatermark } from '@/content/read-watermark';
import { detectThreadTruncation } from '@/content/thread-truncation';
import {
  CONVERSATION_READ_FAILED,
  syncConversation,
  WATERMARK_READ_FAILED,
  type SyncOutcome,
} from '@/content/sync-conversation';
import { confirmDraftSent, openDraftFallback } from '@/content/draft-fallback';
import { showSyncError, showSyncInProgress, showSyncPrompt, showSyncSuccess, dismissSyncNotices } from '@/content/sync-notice';
import { failureReasonLabel } from '@/shared/errors';
import type { ComposerMessage, JarvisEnvelope } from '@/shared/composer';
import { watchUrlChanges, type UrlWatchTeardown } from '@/content/url-watch';
import {
  startBulkSelection,
  stopBulkSelection,
  syncBulkSelectionRoute,
} from '@/content/bulk-selection';
import {
  startBulkActionBar,
  stopBulkActionBar,
  syncBulkActionBarRoute,
} from '@/content/bulk-action-bar';
import {
  initializeBulkSyncQueue,
  subscribeToBulkSyncEvents,
} from '@/content/bulk-sync-queue';
import type { BulkSyncEvent } from '@/content/bulk-sync-types';
import { connectGoogle } from '@/content/auth-status';
import {
  beginSingleThreadSync,
  endSingleThreadSync,
  isBulkSyncActive,
} from '@/content/sync-lock';

const OBSERVER_DEBOUNCE_MS = 250;
const OBSERVER_MAX_WAIT_MS = 750;
const STABILITY_PASSES = 2;
const UNSTABLE_PASSES_BEFORE_UNMOUNT = 2;

let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
let mutationSinceLastPass = true;
let lastCountedAt = 0;
let stableDetection: ConversationDetection = { kind: 'none' };
let stableSignature: string | null = null;
let mountedKey: string | null = null;
let consecutiveMatches = 0;
let consecutiveMisses = 0;
let lastPathname: string | null = null;
let draftFallbackOpening = false;
let stopUrlWatch: UrlWatchTeardown | undefined;
let stopBulkSyncEvents: (() => void) | undefined;

function showBulkAuthPrompt(
  event: Extract<BulkSyncEvent, { type: 'auth-required' }>,
): void {
  showSyncPrompt(event.message, [
    {
      label: 'Connect Google',
      onActivate: () => {
        showSyncInProgress('Connecting to Google…');
        void connectGoogle()
          .then(() => {
            showSyncSuccess(
              event.stage === 'mid-batch'
                ? 'Google reconnected. Use Retry Failed to retry the conversations.'
                : 'Google connected. Start bulk sync again.',
            );
          })
          .catch((connectError: { message?: string }) => {
            showSyncError(
              connectError?.message?.trim() ||
                'Google sign-in could not be completed. Try again.',
            );
          });
      },
    },
    { label: 'Dismiss', onActivate: () => dismissSyncNotices() },
  ]);
}

function detectionKeyFor(pathname: string, contactUrl: string): string {
  return `${pathname}:${contactUrl}`;
}

function isCurrentThread(contactUrl: string): boolean {
  if (!isConversationThread(document.location.href)) return false;
  const root = findThreadRoot(document);
  if (!root) return false;
  const detection = detectConversation(document);
  return detection.kind === 'conversation' && detection.contact.contactUrl === contactUrl;
}

interface SyncRequest {
  threadRoot: HTMLElement;
  contact: ContactRef;
  scope: ScopeId;
  messages?: ComposerMessage[];
}

function showDraftPrompt(threadUrl: string, envelope: JarvisEnvelope, scope: ScopeId): void {
  showSyncPrompt('Draft opened for review. After you send it, confirm here.', [
    {
      label: 'Confirm sent',
      onActivate: () => {
        if (!isCurrentThread(threadUrl)) {
          dismissSyncNotices();
          return;
        }
        confirmDraftSent({
          contactUrl: threadUrl,
          syncId: crypto.randomUUID(),
          lastMessageFingerprint: envelope.lastMessageFingerprint,
          lastMessageTimestampMs: envelope.lastMessageTimestampMs,
          composedAtEpochMs: envelope.composedAtEpochMs,
          scope,
          ...(envelope.historyTruncated ? { historyTruncated: true } : {}),
        })
          .then((result) => {
            if (!isCurrentThread(threadUrl)) return;
            showSyncSuccess(
              result.watermarkAdvanced
                ? 'Draft confirmed.'
                : 'Draft confirmed. Sync point unchanged for this scope.',
            );
          })
          .catch((confirmError: { message?: string }) => {
            if (!isCurrentThread(threadUrl)) return;
            showSyncError(
              confirmError?.message?.trim() ||
                'Could not confirm the draft. Try again.',
            );
          });
      },
    },
    {
      label: 'Dismiss',
      onActivate: () => {
        // No confirmation is reported; the watermark never advances (FR-17).
        dismissSyncNotices();
      },
    },
  ]);
}

function openDraftAndPrompt(threadUrl: string, envelope: JarvisEnvelope, scope: ScopeId): void {
  if (draftFallbackOpening) return;
  draftFallbackOpening = true;
  openDraftFallback({ contactUrl: threadUrl, envelope })
    .then(() => {
      if (!isCurrentThread(threadUrl)) return;
      showDraftPrompt(threadUrl, envelope, scope);
    })
    .catch((fallbackError: { message?: string }) => {
      if (!isCurrentThread(threadUrl)) return;
      console.log('[jarvis-sync] draft fallback failed');
      showSyncError(fallbackError?.message?.trim() || 'Could not open the draft. Try again.');
    })
    .finally(() => {
      draftFallbackOpening = false;
    });
}

function renderFailedSync(
  request: SyncRequest,
  outcome: Extract<SyncOutcome, { status: 'failed' }>,
): void {
  const { contact, scope } = request;
  const threadUrl = contact.contactUrl;

  if (outcome.draftFallback === 'opened' && outcome.envelope) {
    showDraftPrompt(threadUrl, outcome.envelope, scope);
    return;
  }
  if (outcome.draftFallback === 'failed') {
    showSyncError(outcome.error.message?.trim() || 'Could not open the draft. Try again.');
    return;
  }
  if (outcome.error.code === CONVERSATION_READ_FAILED) {
    showSyncError('Could not read the conversation. Try again.');
    return;
  }
  if (outcome.error.code === WATERMARK_READ_FAILED) {
    showSyncError('Could not read sync progress. Nothing was sent.');
    return;
  }
  if (outcome.error.code === 'STORAGE_FAILED') {
    console.log('[jarvis-sync] send preparation failed:', outcome.error.message);
    showSyncError(
      outcome.error.message?.trim() ||
        "Couldn't sync — could not read the saved sync recipient.",
    );
    return;
  }

  const reason = failureReasonLabel(outcome.error.code);
  console.log('[jarvis-sync] send failed:', outcome.error.code);
  const actions = outcome.envelope
    ? [
        {
          label: 'Retry',
          onActivate: () => {
            if (!isCurrentThread(threadUrl)) {
              dismissSyncNotices();
              return;
            }
            showSyncInProgress('Syncing…');
            void syncAndRender(request);
          },
        },
        {
          label: 'Open draft',
          onActivate: () => {
            if (!isCurrentThread(threadUrl)) {
              dismissSyncNotices();
              return;
            }
            openDraftAndPrompt(threadUrl, outcome.envelope!, scope);
          },
        },
      ]
    : undefined;
  showSyncError(
    `Couldn't sync — ${reason}. ${outcome.error.message?.trim() || 'Try again.'}`,
    actions,
  );
}

async function syncAndRender(request: SyncRequest): Promise<void> {
  if (!beginSingleThreadSync()) {
    showSyncError('Bulk sync is running. Wait for it to finish.');
    return;
  }

  try {
    const outcome = await syncConversation({
      threadRoot: request.threadRoot,
      contact: request.contact,
      scope: request.scope,
      messages: request.messages,
      allowDraftFallback: true,
      onComposed: (envelope) => {
        setPendingScope(request.scope);
        setPendingEnvelope(envelope);
      },
    });

    if (!isCurrentThread(request.contact.contactUrl)) return;

    if (outcome.status === 'synced') {
      if (outcome.watermarkError) {
        // Gmail accepted the message, but the sync point did not move. Do not
        // claim otherwise: a retry will re-send these messages.
        showSyncError(
          'Sent, but sync progress could not be saved. Re-syncing may resend these messages.',
        );
        return;
      }
      if (outcome.historyTruncated) {
        showSyncSuccess(
          outcome.watermarkAdvanced
            ? 'Synced to Zoho. Older messages were not loaded, but the sync point advanced to the newest message sent.'
            : 'Synced to Zoho. Only the loaded window was synced — older messages were not loaded, so the sync point was not advanced.',
        );
        return;
      }
      showSyncSuccess(
        outcome.watermarkAdvanced
          ? 'Synced to Zoho.'
          : 'Synced to Zoho. Sync point unchanged for this scope.',
      );
      return;
    }

    if (outcome.status === 'skipped') {
      showSyncError('Nothing to sync in this window yet.');
      return;
    }

    renderFailedSync(request, outcome);
  } finally {
    endSingleThreadSync();
  }
}

function openDropdownForButton(
  button: HTMLElement,
  threadRoot: HTMLElement,
  contact: { contactName: string; contactUrl: string },
): void {
  const messageCount = countVisibleMessages(threadRoot);
  const extraction = extractMessages(threadRoot, contact);
  void readWatermark(contact.contactUrl)
    .then((watermark) => {
      if (isScopeDropdownOpen()) return;
      if (!button.isConnected || !threadRoot.isConnected) return;
      const hasWatermark = watermark !== null;
      const countForScope = async (scope: ScopeId): Promise<number> => {
        const messages = await extraction;
        return filterMessagesByScope(messages, scope, new Date(), {
          watermarkFingerprint: watermark?.fingerprint ?? null,
          watermarkTimestampMs: watermark?.lastMessageTimestampMs ?? null,
        }).length;
      };
      openScopeDropdown({
        anchor: button,
        threadRoot,
        selectedScope: defaultScope(hasWatermark),
        hasWatermark,
        threadTruncated: detectThreadTruncation(threadRoot),
        messageCount,
        countForScope,
        onSelectSelected: () => {
          closeScopeDropdown();
          enterSelectionMode({
            threadRoot,
            contact,
            onSync: (messages) =>
              syncAndRender({ threadRoot, contact, scope: 'selected', messages }),
          });
        },
        onSync: (scope) => syncAndRender({ threadRoot, contact, scope }),
        onCancel: () => {
          closeScopeDropdown();
        },
      });
    })
    .catch(() => {
      // A failed watermark read is not a first sync. Keep the dropdown closed
      // and tell the user instead of silently offering a full re-send.
      if (isScopeDropdownOpen()) return;
      if (!button.isConnected) return;
      showSyncError('Could not read sync progress. Try again.');
    });
}

function mountButton(
  root: HTMLElement,
  contact: { contactName: string; contactUrl: string },
): void {
  mountSyncButton(root, contact, (button) => {
    if (isBulkSyncActive()) {
      showSyncError('Bulk sync is running. Wait for it to finish.');
      return;
    }
    if (isSelectionModeActive()) {
      exitSelectionMode();
      return;
    }
    if (isScopeDropdownOpen()) {
      closeScopeDropdown();
      return;
    }
    const threadRoot = findThreadRoot(document);
    if (threadRoot) {
      openDropdownForButton(button, threadRoot, contact);
    }
  });
}

function unmountAndReset(options: { preserveBulkSession?: boolean } = {}): void {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  if (maxWaitTimer !== undefined) {
    clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
  }
  closeScopeDropdown();
  exitSelectionMode();
  // The bulk queue lives in its own module and must survive intentional
  // SPA navigation between batch threads. Only per-thread UI state is cleared
  // when a batch is active.
  if (!options.preserveBulkSession) {
    setPendingScope(null);
    setPendingEnvelope(null);
    dismissSyncNotices();
  }
  unmountSyncButton();
  mountedKey = null;
  stableSignature = null;
  stableDetection = { kind: 'none' };
  consecutiveMatches = 0;
  consecutiveMisses = 0;
  lastDetectedSignature = null;
  resetSelfSlugCache();
  resetSelectorMismatchState();
}

let lastDetectedSignature: string | null = null;

function applyDetection(): void {
  const path = document.location.pathname;

  // Bulk selection lives on the messaging list and keeps its ids while an open
  // thread is shown. Route both bulk surfaces before the thread-only returns.
  syncBulkSelectionRoute();
  syncBulkActionBarRoute();

  if (lastPathname !== null && path !== lastPathname) {
    // Batch navigation changes the path for every thread on purpose. Preserve
    // the bulk session/results instead of treating that as a user reset.
    unmountAndReset({ preserveBulkSession: isBulkSyncActive() });
    lastPathname = path;
  } else if (lastPathname === null) {
    lastPathname = path;
  }

  if (!isConversationThread(document.location.href)) {
    if (mountedKey !== null) {
      unmountAndReset();
    }
    return;
  }

  const root = findThreadRoot(document);

  if (mountedKey !== null && mountedKey.startsWith(`${path}:`)) {
    const detection = root ? detectConversation(document) : { kind: 'none' as const };
    if (detection.kind === 'conversation' && root) {
      const sig = rosterSignature(root, document);
      if (sig !== null && stableSignature !== null && sig === stableSignature) {
        consecutiveMisses = 0;
        if (!hasSyncButton()) {
          mountButton(root, detection.contact);
        }
        return;
      }
    }
    consecutiveMisses += 1;
    if (consecutiveMisses >= UNSTABLE_PASSES_BEFORE_UNMOUNT) {
      unmountAndReset();
    }
    return;
  }

  if (!root) {
    consecutiveMatches = 0;
    consecutiveMisses += 1;
    if (consecutiveMisses >= UNSTABLE_PASSES_BEFORE_UNMOUNT && mountedKey !== null) {
      unmountAndReset();
    }
    return;
  }

  const detection = detectConversation(document);
  if (detection.kind === 'none') {
    consecutiveMatches = 0;
    consecutiveMisses += 1;
    if (consecutiveMisses >= UNSTABLE_PASSES_BEFORE_UNMOUNT && mountedKey !== null) {
      unmountAndReset();
    }
    return;
  }

  const key = detectionKeyFor(path, detection.contact.contactUrl);
  const sig = rosterSignature(root, document);
  if (sig === null) {
    return;
  }

  if (sig !== lastDetectedSignature) {
    lastDetectedSignature = sig;
    consecutiveMatches = 0;
  }

  const now = Date.now();
  if (sig === stableSignature) {
    if (mutationSinceLastPass && now - lastCountedAt >= OBSERVER_DEBOUNCE_MS) {
      consecutiveMatches += 1;
      lastCountedAt = now;
      mutationSinceLastPass = false;
    }
  } else {
    stableSignature = sig;
    consecutiveMatches = 1;
    lastCountedAt = now;
    mutationSinceLastPass = false;
  }

  if (consecutiveMatches >= STABILITY_PASSES) {
    stableDetection = detection;
    if (mountedKey !== key || !hasSyncButton()) {
      unmountSyncButton();
      const mountRoot = findThreadRoot(document);
      if (mountRoot) {
        mountButton(mountRoot, detection.contact);
        mountedKey = key;
      }
    }
  }
}

function scheduleDetection(): void {
  mutationSinceLastPass = true;
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    applyDetection();
  }, OBSERVER_DEBOUNCE_MS);

  if (maxWaitTimer === undefined) {
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = undefined;
      // Compute the time inside the callback: a value captured when the timer
      // was scheduled is already stale by the time it fires.
      if (Date.now() - lastCountedAt >= OBSERVER_MAX_WAIT_MS) {
        applyDetection();
      }
    }, OBSERVER_MAX_WAIT_MS);
  }
}

function start(): void {
  lastPathname = document.location.pathname;
  initializeBulkSyncQueue();
  stopBulkSyncEvents?.();
  stopBulkSyncEvents = subscribeToBulkSyncEvents((event) => {
    if (event.type === 'auth-required') showBulkAuthPrompt(event);
  });
  startBulkSelection();
  startBulkActionBar();
  applyDetection();
  const observerRoot = document.documentElement ?? document.body;
  new MutationObserver(scheduleDetection).observe(observerRoot, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['href', 'class', 'aria-hidden', 'src', 'alt', 'style', 'hidden'],
  });
  stopUrlWatch?.();
  stopUrlWatch = watchUrlChanges(() => scheduleDetection());
  window.addEventListener(
    'pagehide',
    () => {
      stopUrlWatch?.();
      stopUrlWatch = undefined;
      stopBulkSyncEvents?.();
      stopBulkSyncEvents = undefined;
      stopBulkSelection();
      stopBulkActionBar();
    },
    { once: true },
  );
}

export default defineContentScript({
  matches: ['https://www.linkedin.com/*'],
  main() {
    if (document.body) {
      start();
    } else {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    }
  },
});
