import type { ThreadContext } from '@/content/bulk-sync-types';
import {
  detectConversation,
  findThreadRoot,
  getThreadId,
  isGroupThread,
  isVisible,
  rosterSignature,
} from '@/content/detect-conversation';
import {
  findConversationListRows,
  type ConversationListRow,
} from '@/content/conversation-list';
import { SELECTORS } from '@/content/selectors';
import { hasMessageLoadingSentinel } from '@/content/thread-truncation';

const LINKEDIN_ORIGIN = 'https://www.linkedin.com';
export const THREAD_READY_TIMEOUT_MS = 15_000;
export const THREAD_READY_POLL_MS = 100;

export class ThreadLoadTimeoutError extends Error {
  readonly code = 'THREAD_LOAD_TIMEOUT';
  readonly threadId: string;
  readonly timeoutMs: number;

  constructor(threadId: string, timeoutMs: number) {
    super(`Thread ${threadId} did not render within ${timeoutMs}ms.`);
    this.name = 'ThreadLoadTimeoutError';
    this.threadId = threadId;
    this.timeoutMs = timeoutMs;
  }
}

export class ThreadReadError extends Error {
  readonly code = 'THREAD_LOAD_FAILED';
  readonly threadId: string;

  constructor(threadId: string, message: string) {
    super(message);
    this.name = 'ThreadReadError';
    this.threadId = threadId;
  }
}

export function threadUrl(threadId: string): string {
  return `${LINKEDIN_ORIGIN}/messaging/thread/${encodeURIComponent(threadId)}/`;
}

/** Sidebar row for a thread id, or null when it is virtualized off-screen. */
export function findThreadRow(
  threadId: string,
  doc: Document = document,
): ConversationListRow | null {
  return findConversationListRows(doc).find((row) => row.threadId === threadId) ?? null;
}

export interface OpenThreadDependencies {
  doc?: Document;
  /** Test seam for the row click. */
  click?: (link: HTMLAnchorElement) => void;
  /** Test seam for the URL fallback. */
  navigate?: (threadId: string) => void;
}

export type ThreadOpenMethod = 'row' | 'url';

/**
 * Open a thread through its rendered sidebar row. When the row is not mounted
 * (virtualized list) fall back to a same-document URL navigation so the batch
 * keeps its in-memory state instead of doing a full page reload.
 */
export function openConversationThread(
  threadId: string,
  deps: OpenThreadDependencies = {},
): ThreadOpenMethod {
  const doc = deps.doc ?? document;
  const row = findThreadRow(threadId, doc);
  if (row) {
    (deps.click ?? ((link: HTMLAnchorElement) => link.click()))(row.link);
    return 'row';
  }
  (deps.navigate ?? navigateToThreadUrl)(threadId);
  return 'url';
}

export interface NavigateThreadDependencies {
  hrefForThread?: (threadId: string) => string;
  pushState?: (url: string) => void;
  dispatchPopState?: () => void;
}

/**
 * SPA/URL fallback. `pushState` alone changes the address bar but LinkedIn's
 * router only reacts to an event, so a synthetic `popstate` is dispatched.
 */
export function navigateToThreadUrl(
  threadId: string,
  deps: NavigateThreadDependencies = {},
): void {
  const href = (deps.hrefForThread ?? threadUrl)(threadId);
  const pushState =
    deps.pushState ?? ((url: string) => window.history.pushState(null, '', url));
  pushState(href);

  const dispatchPopState =
    deps.dispatchPopState ??
    (() => {
      const event =
        typeof PopStateEvent === 'function'
          ? new PopStateEvent('popstate', { state: window.history.state })
          : new Event('popstate');
      window.dispatchEvent(event);
    });
  dispatchPopState();
}

function countVisibleMessageRows(root: HTMLElement): number {
  const seen = new Set<HTMLElement>();
  for (const selector of SELECTORS.messageRows) {
    for (const row of root.querySelectorAll<HTMLElement>(selector)) {
      if (isVisible(row)) seen.add(row);
    }
  }
  return seen.size;
}

export interface ThreadInspection {
  urlMatches: boolean;
  hasRoot: boolean;
  rosterReady: boolean;
  groupThread: boolean;
  hasMessageList: boolean;
  messageRowCount: number;
  loading: boolean;
  ready: boolean;
}

/**
 * One non-mutating snapshot of how far the target thread has rendered.
 *
 * A one-to-one thread is ready once the URL, `.msg-thread`, a single-participant
 * roster signature, the message list and at least one visible message row are
 * present and no loading sentinel remains. A group thread has no roster
 * signature, so it counts as ready when the group roster is recognizable; the
 * queue then records the explicit group skip instead of timing out.
 */
export function inspectThread(
  threadId: string,
  doc: Document = document,
): ThreadInspection {
  const urlMatches = getThreadId(doc.location.href) === threadId;
  const root = findThreadRoot(doc);
  if (!root) {
    return {
      urlMatches,
      hasRoot: false,
      rosterReady: false,
      groupThread: false,
      hasMessageList: false,
      messageRowCount: 0,
      loading: false,
      ready: false,
    };
  }

  const groupThread = isGroupThread(root);
  const signature = rosterSignature(root, doc);
  const hasMessageList = root.querySelector(SELECTORS.messageList) !== null;
  const messageRowCount = countVisibleMessageRows(root);
  const loading = hasMessageLoadingSentinel(root);
  const rosterReady = groupThread || signature !== null;
  const ready =
    urlMatches && rosterReady && hasMessageList && messageRowCount > 0 && !loading;

  return {
    urlMatches,
    hasRoot: true,
    rosterReady,
    groupThread,
    hasMessageList,
    messageRowCount,
    loading,
    ready,
  };
}

export interface WaitForThreadReadyOptions {
  doc?: Document;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Injectable clock, used by fake-timer tests. */
  now?: () => number;
  sleep?: (timeoutMs: number) => Promise<void>;
}

function defaultSleep(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, timeoutMs);
  });
}

function buildThreadContext(threadId: string, doc: Document): ThreadContext {
  const root = findThreadRoot(doc);
  if (!root) {
    throw new ThreadReadError(threadId, 'The thread rendered, then disappeared.');
  }
  if (isGroupThread(root)) {
    return { root, contact: null, group: true };
  }

  const detection = detectConversation(doc);
  if (detection.kind !== 'conversation') {
    throw new ThreadReadError(threadId, 'Could not identify the conversation contact.');
  }
  return { root, contact: detection.contact, group: false };
}

/**
 * Wait for the target thread to be fully readable, then resolve its contact.
 * Times out with `ThreadLoadTimeoutError` so one bad thread cannot stall the
 * batch forever; the caller records a failure and moves on.
 */
export async function waitForThreadReady(
  threadId: string,
  options: WaitForThreadReadyOptions = {},
): Promise<ThreadContext> {
  const doc = options.doc ?? document;
  const timeoutMs = options.timeoutMs ?? THREAD_READY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? THREAD_READY_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + timeoutMs;

  for (;;) {
    if (inspectThread(threadId, doc).ready) {
      return buildThreadContext(threadId, doc);
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new ThreadLoadTimeoutError(threadId, timeoutMs);
    }
    await sleep(Math.min(pollIntervalMs, remaining));
  }
}
