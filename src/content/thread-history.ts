import type { ContactRef } from '@/content/detect-conversation';
import { extractMessagesWithRows } from '@/content/extract-messages';
import { SELECTORS } from '@/content/selectors';
import {
  detectThreadTruncation,
  findMessageScrollContainer,
  hasMessageLoadingSentinel,
} from '@/content/thread-truncation';
import type { ComposerMessage } from '@/shared/composer';
import { normalizeFingerprintText } from '@/shared/fingerprint';
import type { ScopeId } from '@/shared/scopes';

/**
 * Long-thread history loading (issue #16).
 *
 * LinkedIn renders only a window of a long conversation. For scopes that need
 * older messages we repeatedly move the message list to the top, wait for the
 * list to grow (or for the loading sentinel to disappear), and merge each new
 * window by fingerprint. A timeout, a round cap and caller cancellation bound
 * the work so the UI can never be stuck behind a page that refuses to load.
 */

export const HISTORY_LOAD_TIMEOUT_MS = 20_000;
export const HISTORY_LOAD_ROUND_TIMEOUT_MS = 2_000;
export const HISTORY_LOAD_SETTLE_TIMEOUT_MS = 1_000;
export const HISTORY_LOAD_MAX_ROUNDS = 40;
export const HISTORY_LOAD_POLL_MS = 100;

/**
 * A list at scrollTop 0 can still have loadable history: LinkedIn only removes
 * the truncation signal after older messages arrive asynchronously. Require
 * this many consecutive no-change rounds before declaring the thread complete.
 */
const SETTLE_ROUNDS = 2;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export type HistoryTruncationReason = 'timeout' | 'cap' | 'scope' | 'cancelled';

export interface ThreadHistoryResult {
  /** Loaded messages, deduplicated by fingerprint and in chronological order. */
  messages: ComposerMessage[];
  /**
   * True when older history may still exist but was not loaded. The caller
   * must not claim a complete sync (or advance the watermark for a scope that
   * covers the whole thread).
   */
  truncated: boolean;
  reason?: HistoryTruncationReason;
  /** Number of scroll attempts. Zero when the loaded window was already enough. */
  rounds: number;
  cancelled: boolean;
}

export type HistoryWaitOutcome = 'changed' | 'timeout' | 'cancelled';

export interface ThreadHistoryOptions {
  /** Scope decides whether older history is required. */
  scope: ScopeId;
  /** Overall budget for all rounds. */
  timeoutMs?: number;
  /** Budget for the first scroll round after new history may still be useful. */
  roundTimeoutMs?: number;
  /**
   * Budget for the confirmation rounds that run after the truncation signal
   * disappears, so an async load is not mistaken for a complete thread.
   */
  settleTimeoutMs?: number;
  /** Safety cap on the number of scroll rounds. */
  maxRounds?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (timeoutMs: number) => Promise<void>;
  /** Stop between rounds when the caller cancelled the batch. */
  isCancelled?: () => boolean;
  /** Test seam: the element that scrolls the message list. */
  scrollContainer?: HTMLElement | null;
  /** Test seam: replace the native scrollTop write/scroll event. */
  scrollToTop?: (container: HTMLElement) => void;
}

interface ListSnapshot {
  rowCount: number;
  scrollHeight: number;
  loading: boolean;
}

function defaultSleep(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, timeoutMs);
  });
}

function defaultScrollToTop(container: HTMLElement): void {
  try {
    container.scrollTop = 0;
  } catch {
    // A read-only scrollTop (some test doubles) must not break the loop.
  }
  container.dispatchEvent(new Event('scroll', { bubbles: true }));
}

/**
 * `entire-thread` and `last-week` can need messages above the rendered window.
 * `last-day` usually fits in LinkedIn's window and keeps the explicit
 * loaded-window status instead of scrolling (option B, see issue #16).
 * `selected` and `since-last-sync` keep their existing behavior.
 */
export function scopeLoadsOlderHistory(scope: ScopeId): boolean {
  return scope === 'entire-thread' || scope === 'last-week';
}

function countMessageRows(root: HTMLElement): number {
  const seen = new Set<HTMLElement>();
  for (const selector of SELECTORS.messageRows) {
    for (const row of root.querySelectorAll<HTMLElement>(selector)) {
      seen.add(row);
    }
  }
  return seen.size;
}

function snapshot(root: HTMLElement, container: HTMLElement): ListSnapshot {
  return {
    rowCount: countMessageRows(root),
    scrollHeight: container.scrollHeight,
    loading: hasMessageLoadingSentinel(root),
  };
}

function hasChanged(before: ListSnapshot, after: ListSnapshot): boolean {
  return (
    after.rowCount !== before.rowCount ||
    after.scrollHeight !== before.scrollHeight ||
    after.loading !== before.loading
  );
}

function messageKey(message: ComposerMessage): string {
  if (message.fingerprint) return `fp:${message.fingerprint}`;
  return [
    'fallback',
    message.senderKey,
    message.timestampMs ?? 'unknown',
    normalizeFingerprintText(message.text),
  ].join('|');
}

function dedupe(messages: ComposerMessage[]): ComposerMessage[] {
  const seen = new Set<string>();
  const unique: ComposerMessage[] = [];
  for (const message of messages) {
    const key = messageKey(message);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(message);
  }
  return unique;
}

/**
 * Merge a freshly extracted window into the accumulated history.
 *
 * LinkedIn normally prepends older messages, so the common case has a new
 * prefix followed by the already-seen window. A virtualized list can instead
 * drop everything we saw before; in that case both orders are unknown and the
 * union is sorted chronologically.
 */
export function mergeHistoryMessages(
  accumulated: ComposerMessage[],
  current: ComposerMessage[],
): ComposerMessage[] {
  const base = dedupe(accumulated);
  const next = dedupe(current);
  if (next.length === 0) return base;
  if (base.length === 0) return next;

  const baseKeys = new Set(base.map(messageKey));
  const firstOverlap = next.findIndex((message) => baseKeys.has(messageKey(message)));

  if (firstOverlap < 0) {
    return sortChronologically([...base, ...next]);
  }

  let lastOverlap = firstOverlap;
  for (let index = next.length - 1; index >= firstOverlap; index -= 1) {
    if (baseKeys.has(messageKey(next[index]!))) {
      lastOverlap = index;
      break;
    }
  }

  const olderPrefix = next.slice(0, firstOverlap);
  const newerSuffix = next
    .slice(lastOverlap + 1)
    .filter((message) => !baseKeys.has(messageKey(message)));
  const newMiddle = next
    .slice(firstOverlap, lastOverlap + 1)
    .filter((message) => !baseKeys.has(messageKey(message)));

  if (newMiddle.length > 0) {
    return sortChronologically([...base, ...next]);
  }
  return [...olderPrefix, ...base, ...newerSuffix];
}

/**
 * Chronological sort that mirrors the composer's handling of rows without
 * their own timestamp: carry the previous timestamp forward, then borrow the
 * next known timestamp for a leading run of untimed rows.
 */
function sortChronologically(messages: ComposerMessage[]): ComposerMessage[] {
  let carry: number | null = null;
  const keys = messages.map((message) => {
    const key = message.timestampMs ?? carry;
    if (message.timestampMs !== null) carry = message.timestampMs;
    return key;
  });

  let lookahead: number | null = null;
  for (let index = keys.length - 1; index >= 0; index -= 1) {
    if (keys[index] === null) {
      keys[index] = lookahead;
    } else {
      lookahead = keys[index];
    }
  }

  return messages
    .map((message, index) => ({ message, key: keys[index] ?? null, index }))
    .sort((a, b) => {
      if (a.key !== null && b.key !== null) return a.key - b.key || a.index - b.index;
      if (a.key === null && b.key === null) return a.index - b.index;
      return a.key === null ? 1 : -1;
    })
    .map((entry) => entry.message);
}

async function extractWindow(
  root: HTMLElement,
  contact: ContactRef,
  now: Date,
): Promise<ComposerMessage[]> {
  const entries = await extractMessagesWithRows(root, contact, now);
  return entries.map((entry) => entry.message);
}

async function waitForHistory(
  root: HTMLElement,
  container: HTMLElement,
  before: ListSnapshot,
  options: Required<Pick<ThreadHistoryOptions, 'now' | 'sleep' | 'isCancelled' | 'pollIntervalMs'>>,
  timeoutMs: number,
): Promise<HistoryWaitOutcome> {
  const deadline = options.now() + timeoutMs;
  for (;;) {
    if (options.isCancelled()) return 'cancelled';
    // Deliberately do not inspect `detectThreadTruncation` here: it drops to
    // false the moment scrollTop reaches 0, before an async older-message load
    // has had a chance to start. Only a content/sentinel change (or a full
    // settle window) may end the round.
    if (hasChanged(before, snapshot(root, container))) return 'changed';
    const remaining = deadline - options.now();
    if (remaining <= 0) return 'timeout';
    await options.sleep(Math.min(options.pollIntervalMs, remaining));
  }
}

function stopAtTimestamp(scope: ScopeId, now: Date): number | undefined {
  return scope === 'last-week' ? now.getTime() - WEEK_MS : undefined;
}

function reachedStopAt(messages: ComposerMessage[], stopAt: number | undefined): boolean {
  if (stopAt === undefined) return false;
  return messages.some(
    (message) => message.timestampMs !== null && message.timestampMs <= stopAt,
  );
}

/**
 * Read a thread, loading older history first when the scope needs it.
 *
 * Never throws for a page that fails to load more: the returned result carries
 * `truncated` plus a reason so callers can report the partial window and avoid
 * advancing the watermark past unsynced messages.
 */
export async function extractThreadHistory(
  root: HTMLElement,
  contact: ContactRef,
  now: Date = new Date(),
  options: ThreadHistoryOptions = { scope: 'entire-thread' },
): Promise<ThreadHistoryResult> {
  const scope = options.scope;
  const nowFn = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const isCancelled = options.isCancelled ?? (() => false);
  const pollIntervalMs = options.pollIntervalMs ?? HISTORY_LOAD_POLL_MS;
  const timeoutMs = options.timeoutMs ?? HISTORY_LOAD_TIMEOUT_MS;
  const roundTimeoutMs = options.roundTimeoutMs ?? HISTORY_LOAD_ROUND_TIMEOUT_MS;
  const settleTimeoutMs = options.settleTimeoutMs ?? HISTORY_LOAD_SETTLE_TIMEOUT_MS;
  const maxRounds = options.maxRounds ?? HISTORY_LOAD_MAX_ROUNDS;
  const scrollToTop = options.scrollToTop ?? defaultScrollToTop;
  const stopAt = stopAtTimestamp(scope, now);

  let messages: ComposerMessage[] = [];
  const absorb = async (): Promise<void> => {
    const window = await extractWindow(root, contact, now);
    messages = mergeHistoryMessages(messages, window);
  };

  await absorb();

  if (!scopeLoadsOlderHistory(scope)) {
    const truncated = detectThreadTruncation(root);
    return {
      messages,
      truncated,
      ...(truncated ? { reason: 'scope' as const } : {}),
      rounds: 0,
      cancelled: false,
    };
  }

  if (reachedStopAt(messages, stopAt)) {
    return { messages, truncated: false, rounds: 0, cancelled: false };
  }

  const container =
    options.scrollContainer !== undefined
      ? options.scrollContainer
      : findMessageScrollContainer(root);

  let rounds = 0;
  let noChangeRounds = 0;
  let cancelled = false;
  let reason: HistoryTruncationReason | undefined;
  const deadline = nowFn() + timeoutMs;

  if (container) {
    const waitOptions = { now: nowFn, sleep, isCancelled, pollIntervalMs };
    for (;;) {
      if (isCancelled()) {
        cancelled = true;
        reason = 'cancelled';
        break;
      }

      if (detectThreadTruncation(root)) {
        // Still visibly truncated: any no-change streak is irrelevant.
        noChangeRounds = 0;
      } else if (rounds === 0) {
        // Nothing ever indicated older history; the loaded window is all there
        // is to read and there is no reason to touch the user's scroll position.
        break;
      } else if (noChangeRounds >= SETTLE_ROUNDS) {
        // The truncation signal dropped after a scroll and two full settle
        // windows produced no content change: the thread is genuinely complete.
        break;
      }

      if (reachedStopAt(messages, stopAt)) break;
      if (rounds >= maxRounds) {
        reason = 'cap';
        break;
      }
      const remaining = deadline - nowFn();
      if (remaining <= 0) {
        reason = 'timeout';
        break;
      }

      const before = snapshot(root, container);
      try {
        scrollToTop(container);
      } catch {
        reason = 'timeout';
        break;
      }
      rounds += 1;
      const outcome = await waitForHistory(
        root,
        container,
        before,
        waitOptions,
        Math.min(noChangeRounds > 0 ? settleTimeoutMs : roundTimeoutMs, remaining),
      );

      if (outcome === 'cancelled') {
        cancelled = true;
        reason = 'cancelled';
        break;
      }

      await absorb();

      if (outcome === 'timeout') {
        if (reachedStopAt(messages, stopAt)) {
          reason = undefined;
          break;
        }
        if (detectThreadTruncation(root)) {
          reason = 'timeout';
          break;
        }
        noChangeRounds += 1;
      } else {
        noChangeRounds = 0;
      }
    }
  }

  // Include content that landed while the last wait was resolving.
  await absorb();

  const olderRemain = detectThreadTruncation(root);
  const truncated = cancelled || (olderRemain && !reachedStopAt(messages, stopAt));
  if (!truncated) {
    reason = undefined;
  } else if (reason === undefined) {
    reason = container ? 'scope' : 'timeout';
  }

  if (rounds > 0 && container) {
    // Leave the newest messages in view instead of the oldest loaded batch.
    try {
      container.scrollTop = container.scrollHeight;
    } catch {
      // A test double with a read-only scrollTop must not fail the read.
    }
  }

  return {
    messages,
    truncated,
    ...(reason ? { reason } : {}),
    rounds,
    cancelled,
  };
}
