import {
  clearBulkSelection,
  clearSyncedBulkSelection,
  getSelectedThreadCount,
  isLinkedInMessagingUrl,
  isMessagingListRoute,
  selectAllVisibleConversations,
  subscribeToBulkSelection,
} from '@/content/bulk-selection';
import { subscribeToBulkSession } from '@/content/bulk-session';
import {
  cancelBulkSync,
  getBulkSyncStateSnapshot,
  retryFailedBulkSync,
  startBulkSync,
  type BulkSyncStartResult,
} from '@/content/bulk-sync-queue';
import {
  BULK_SYNC_EVENT,
  type BulkSyncEvent,
  type BulkThreadOutcome,
} from '@/content/bulk-sync-types';
import { getConversationRowTitle } from '@/content/conversation-list';
import { closeScopeDropdown } from '@/content/scope-dropdown';
import { exitSelectionMode, isSelectionModeActive } from '@/content/selection-mode';
import type { HistoryTruncationReason } from '@/content/thread-history';
import { findThreadRow } from '@/content/thread-navigation';
import { failureReasonLabel } from '@/shared/errors';
import { SCOPE_OPTIONS, type ScopeId } from '@/shared/scopes';

/**
 * Floating bulk action bar for the messaging list.
 *
 * The bar is the single surface for selection, scope, run progress, per-thread
 * results and retry. It deliberately consumes the queue's public progress
 * events (`jarvis:bulk-sync-progress`) and never reaches into queue internals.
 *
 * During a batch the queue navigates to each conversation, so the bar stays
 * mounted across messaging routes and only hides on non-messaging pages. It is
 * fixed-positioned instead of living inside the virtualized conversation list
 * so LinkedIn re-renders cannot remove it mid-run.
 */

const STYLE_ID = 'jarvis-bulk-action-bar-styles';
const BAR_ATTRIBUTE = 'data-jarvis-bulk-action-bar';
const Z_INDEX = 2147483003;

const BULK_SCOPES = [
  'since-last-sync',
  'last-day',
  'last-week',
  'entire-thread',
] as const;

type BulkScopeId = (typeof BULK_SCOPES)[number];

function isBulkScope(value: string): value is BulkScopeId {
  return (BULK_SCOPES as readonly string[]).includes(value);
}

interface BarElements {
  bar: HTMLElement;
  count: HTMLElement;
  scope: HTMLSelectElement;
  selectionActions: HTMLElement;
  selectAll: HTMLButtonElement;
  deselect: HTMLButtonElement;
  sync: HTMLButtonElement;
  progress: HTMLElement;
  progressBar: HTMLElement;
  progressFill: HTMLElement;
  progressLabel: HTMLElement;
  current: HTMLElement;
  cancel: HTMLButtonElement;
  summary: HTMLElement;
  summaryText: HTMLElement;
  retry: HTMLButtonElement;
  results: HTMLElement;
  resultsToggle: HTMLButtonElement;
  resultsList: HTMLElement;
  notice: HTMLElement;
  live: HTMLElement;
}

let started = false;
let elements: BarElements | null = null;
let selectedScope: BulkScopeId = 'since-last-sync';
let resultsExpanded = false;
let noticeMessage = '';
const threadNames = new Map<string, string>();

let unsubscribeSelection: (() => void) | null = null;
let unsubscribeSession: (() => void) | null = null;

function ensureStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.jarvis-bulk-action-bar {
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  z-index: ${Z_INDEX};
  box-sizing: border-box;
  width: min(760px, calc(100vw - 32px));
  max-height: min(70vh, 520px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  background: #ffffff;
  border: 1px solid #e9e9e9;
  border-radius: 12px;
  box-shadow: 0 0 0 1px rgba(0,0,0,0.08), 0 8px 24px rgba(0,0,0,0.16);
  font-family: inherit;
  font-size: 13px;
  line-height: 18px;
  color: #191919;
}
.jarvis-bulk-action-bar[hidden],
.jarvis-bulk-action-bar [hidden] {
  display: none !important;
}
.jarvis-bulk-action-bar__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.jarvis-bulk-action-bar__count {
  margin-right: auto;
  font-weight: 600;
  white-space: nowrap;
}
.jarvis-bulk-action-bar__scope {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #666666;
}
.jarvis-bulk-action-bar__scope select {
  font: inherit;
  font-size: 13px;
  color: #191919;
  background: #ffffff;
  border: 1px solid #b7b7b7;
  border-radius: 4px;
  padding: 3px 6px;
}
.jarvis-bulk-action-bar button {
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  color: #0a66c2;
  background: none;
  border: 1px solid transparent;
  border-radius: 999px;
  padding: 4px 10px;
  cursor: pointer;
}
.jarvis-bulk-action-bar button:hover:not(:disabled) {
  background: #f3f2ef;
}
.jarvis-bulk-action-bar button:focus-visible,
.jarvis-bulk-action-bar select:focus-visible {
  outline: 2px solid #444ce7 !important;
  outline-offset: 2px !important;
}
.jarvis-bulk-action-bar button:disabled {
  color: #666666;
  opacity: 0.5;
  cursor: not-allowed;
}
.jarvis-bulk-action-bar__primary {
  color: #ffffff !important;
  background: #0a66c2 !important;
  border-radius: 999px !important;
  padding: 5px 14px !important;
}
.jarvis-bulk-action-bar__primary:hover:not(:disabled) {
  background: #004182 !important;
}
.jarvis-bulk-action-bar__primary:disabled {
  color: #ffffff !important;
}
.jarvis-bulk-action-bar__danger {
  color: #b24020 !important;
}
.jarvis-bulk-action-bar__progress-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.jarvis-bulk-action-bar__progress-track {
  flex: 1 1 160px;
  height: 8px;
  min-width: 120px;
  background: #e9e9e9;
  border-radius: 999px;
  overflow: hidden;
}
.jarvis-bulk-action-bar__progress-fill {
  width: 0;
  height: 100%;
  background: #0a66c2;
  border-radius: inherit;
  transition: width 160ms ease-out;
}
.jarvis-bulk-action-bar__progress-label {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.jarvis-bulk-action-bar__current {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #666666;
}
.jarvis-bulk-action-bar__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.jarvis-bulk-action-bar__summary-text {
  margin: 0;
  margin-right: auto;
  font-weight: 600;
}
.jarvis-bulk-action-bar__results {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.jarvis-bulk-action-bar__results-toggle {
  align-self: flex-start;
}
.jarvis-bulk-action-bar__results-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 180px;
  overflow-y: auto;
  border-top: 1px solid #e9e9e9;
}
.jarvis-bulk-action-bar__result {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: baseline;
  padding: 5px 2px;
  border-bottom: 1px solid #f1f1f1;
}
.jarvis-bulk-action-bar__result-name {
  font-weight: 600;
  min-width: 0;
  overflow-wrap: anywhere;
}
.jarvis-bulk-action-bar__result-status {
  color: #666666;
}
.jarvis-bulk-action-bar__result[data-status="failed"] .jarvis-bulk-action-bar__result-status {
  color: #b24020;
  font-weight: 600;
}
.jarvis-bulk-action-bar__result[data-status="synced"] .jarvis-bulk-action-bar__result-status {
  color: #057642;
  font-weight: 600;
}
/* Partial history is signalled primarily by the status text; the border keeps
   the row scannable for people who cannot rely on colour. */
.jarvis-bulk-action-bar__result[data-truncated="true"] {
  border-left: 3px solid #b28a2d;
  padding-left: 8px;
}
.jarvis-bulk-action-bar__result[data-truncated="true"] .jarvis-bulk-action-bar__result-status {
  font-style: italic;
}
.jarvis-bulk-action-bar__notice {
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: #fdf3f0;
  color: #7a2e17;
}
.jarvis-bulk-action-bar__live {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
`;
  document.head.appendChild(style);
}

function removeStyles(): void {
  document.getElementById(STYLE_ID)?.remove();
}

function button(label: string, attribute: string, className = ''): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.setAttribute(attribute, '');
  if (className) element.className = className;
  return element;
}

function createBar(): BarElements {
  const bar = document.createElement('section');
  bar.className = 'jarvis-bulk-action-bar';
  bar.setAttribute(BAR_ATTRIBUTE, '');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Bulk sync');
  bar.hidden = true;

  const row = document.createElement('div');
  row.className = 'jarvis-bulk-action-bar__row';

  const count = document.createElement('span');
  count.className = 'jarvis-bulk-action-bar__count';
  count.setAttribute('aria-live', 'polite');
  count.setAttribute('aria-atomic', 'true');

  const scopeLabel = document.createElement('label');
  scopeLabel.className = 'jarvis-bulk-action-bar__scope';
  const scopeText = document.createElement('span');
  scopeText.textContent = 'Time range';
  const scope = document.createElement('select');
  scope.setAttribute('data-jarvis-bulk-scope', '');
  scope.setAttribute('aria-label', 'Sync time range');
  for (const option of SCOPE_OPTIONS) {
    if (option.id === 'selected') continue;
    if (!isBulkScope(option.id)) continue;
    const item = document.createElement('option');
    item.value = option.id;
    item.textContent = option.label;
    item.selected = option.id === selectedScope;
    scope.appendChild(item);
  }
  scope.addEventListener('change', () => {
    if (isBulkScope(scope.value)) selectedScope = scope.value;
  });
  scopeLabel.append(scopeText, scope);

  const selectAll = button('Select All Visible', 'data-jarvis-bulk-select-all');
  selectAll.addEventListener('click', () => {
    selectAllVisibleConversations();
    render();
  });

  const deselect = button('Deselect All', 'data-jarvis-bulk-deselect');
  deselect.addEventListener('click', () => {
    clearBulkSelection();
    render();
  });

  const sync = button(
    'Sync Selected',
    'data-jarvis-bulk-sync',
    'jarvis-bulk-action-bar__primary',
  );
  sync.addEventListener('click', () => {
    closeScopeDropdown();
    if (isSelectionModeActive()) exitSelectionMode();
    beginBatch(startBulkSync({ scope: selectedScope }));
  });

  const selectionActions = document.createElement('span');
  selectionActions.className = 'jarvis-bulk-action-bar__row';
  selectionActions.append(selectAll, deselect, sync);

  row.append(count, scopeLabel, selectionActions);

  const progress = document.createElement('div');
  progress.className = 'jarvis-bulk-action-bar__progress-row';
  progress.hidden = true;

  const progressBar = document.createElement('div');
  progressBar.className = 'jarvis-bulk-action-bar__progress-track';
  progressBar.setAttribute('role', 'progressbar');
  progressBar.setAttribute('data-jarvis-bulk-progress', '');
  progressBar.setAttribute('aria-label', 'Bulk sync progress');
  progressBar.setAttribute('aria-valuemin', '0');
  progressBar.setAttribute('aria-valuemax', '0');
  progressBar.setAttribute('aria-valuenow', '0');
  const progressFill = document.createElement('div');
  progressFill.className = 'jarvis-bulk-action-bar__progress-fill';
  progressBar.appendChild(progressFill);

  const progressLabel = document.createElement('span');
  progressLabel.className = 'jarvis-bulk-action-bar__progress-label';
  progressLabel.setAttribute('data-jarvis-bulk-progress-label', '');

  const current = document.createElement('span');
  current.className = 'jarvis-bulk-action-bar__current';
  current.setAttribute('data-jarvis-bulk-current', '');

  const cancel = button(
    'Cancel',
    'data-jarvis-bulk-cancel',
    'jarvis-bulk-action-bar__danger',
  );
  cancel.addEventListener('click', () => {
    cancelBulkSync();
    render();
  });

  progress.append(progressBar, progressLabel, current, cancel);

  const summary = document.createElement('div');
  summary.className = 'jarvis-bulk-action-bar__summary';
  summary.hidden = true;
  const summaryText = document.createElement('p');
  summaryText.className = 'jarvis-bulk-action-bar__summary-text';
  summaryText.setAttribute('data-jarvis-bulk-summary', '');
  const retry = button(
    'Retry Failed',
    'data-jarvis-bulk-retry',
    'jarvis-bulk-action-bar__primary',
  );
  retry.addEventListener('click', () => {
    closeScopeDropdown();
    if (isSelectionModeActive()) exitSelectionMode();
    beginBatch(retryFailedBulkSync({ scope: selectedScope }));
  });
  summary.append(summaryText, retry);

  const results = document.createElement('div');
  results.className = 'jarvis-bulk-action-bar__results';
  results.hidden = true;
  const resultsToggle = button('Show results', 'data-jarvis-bulk-results-toggle');
  resultsToggle.setAttribute('aria-expanded', 'false');
  resultsToggle.setAttribute('aria-controls', 'jarvis-bulk-results-list');
  resultsToggle.addEventListener('click', () => {
    resultsExpanded = !resultsExpanded;
    render();
  });
  const resultsList = document.createElement('ul');
  resultsList.id = 'jarvis-bulk-results-list';
  resultsList.className = 'jarvis-bulk-action-bar__results-list';
  resultsList.setAttribute('data-jarvis-bulk-results', '');
  resultsList.setAttribute('aria-label', 'Bulk sync results');
  results.append(resultsToggle, resultsList);

  const notice = document.createElement('p');
  notice.className = 'jarvis-bulk-action-bar__notice';
  notice.setAttribute('data-jarvis-bulk-notice', '');
  notice.hidden = true;

  const live = document.createElement('p');
  live.className = 'jarvis-bulk-action-bar__live';
  live.setAttribute('data-jarvis-bulk-live', '');
  live.setAttribute('aria-live', 'polite');
  live.setAttribute('aria-atomic', 'true');

  bar.append(row, progress, summary, results, notice, live);
  return {
    bar,
    count,
    scope,
    selectionActions,
    selectAll,
    deselect,
    sync,
    progress,
    progressBar,
    progressFill,
    progressLabel,
    current,
    cancel,
    summary,
    summaryText,
    retry,
    results,
    resultsToggle,
    resultsList,
    notice,
    live,
  };
}

function ensureBar(): BarElements {
  if (elements === null) {
    elements = createBar();
  }
  if (!elements.bar.isConnected) {
    document.body.appendChild(elements.bar);
  }
  elements.scope.value = selectedScope;
  return elements;
}

function rowTitle(threadId: string): string {
  try {
    const row = findThreadRow(threadId);
    return row ? getConversationRowTitle(row.row).trim() : '';
  } catch {
    return '';
  }
}

function nameFor(threadId: string): string {
  const known = threadNames.get(threadId);
  if (known) return known;
  return rowTitle(threadId) || `Conversation ${threadId}`;
}

function truncationSuffix(
  truncated: boolean | undefined,
  reason: HistoryTruncationReason | undefined,
): string {
  if (!truncated) return '';
  return ` · partial history${reason ? ` (${reason})` : ''}`;
}

function isTruncatedOutcome(outcome: BulkThreadOutcome | undefined): boolean {
  if (!outcome) return false;
  if (outcome.status === 'synced' || outcome.status === 'skipped') {
    return outcome.historyTruncated === true;
  }
  return false;
}

function statusFor(
  outcome: BulkThreadOutcome | undefined,
  isCurrent: boolean,
): { status: string; label: string; truncated: boolean } {
  if (!outcome) {
    return isCurrent
      ? { status: 'syncing', label: 'Syncing…', truncated: false }
      : { status: 'waiting', label: 'Waiting', truncated: false };
  }
  switch (outcome.status) {
    case 'synced': {
      const unit = outcome.messageCount === 1 ? 'message' : 'messages';
      return {
        status: 'synced',
        truncated: outcome.historyTruncated === true,
        label: `Synced · ${outcome.messageCount} ${unit}${truncationSuffix(
          outcome.historyTruncated,
          outcome.truncationReason,
        )}`,
      };
    }
    case 'skipped': {
      // `historyTruncated` is only meaningful for no-new-messages, where the
      // watermark comparison covered an incomplete window.
      const truncated =
        outcome.reason === 'no-new-messages' && outcome.historyTruncated === true;
      return {
        status: 'skipped',
        truncated,
        label:
          outcome.reason === 'group-thread'
            ? 'Skipped: group thread'
            : `Skipped: no new messages${truncationSuffix(
                truncated,
                outcome.truncationReason,
              )}`,
      };
    }
    case 'failed': {
      const reason =
        outcome.error.message.trim() || failureReasonLabel(outcome.error.code);
      return { status: 'failed', label: `Failed: ${reason}`, truncated: false };
    }
    case 'not-attempted':
      return { status: 'not-attempted', label: 'Not attempted', truncated: false };
  }
}

function summaryFor(snapshot: ReturnType<typeof getBulkSyncStateSnapshot>): string {
  const parts = [
    `${snapshot.counts.synced} succeeded`,
    `${snapshot.counts.skipped} skipped`,
    `${snapshot.counts.failed} failed`,
  ];
  if (snapshot.counts.notAttempted > 0) {
    parts.push(`${snapshot.counts.notAttempted} not attempted`);
  }
  const partialHistory = snapshot.threadIds.filter((threadId) =>
    isTruncatedOutcome(snapshot.results[threadId]),
  ).length;
  if (partialHistory > 0) {
    parts.push(
      `${partialHistory} partial ${partialHistory === 1 ? 'history' : 'histories'}`,
    );
  }
  return `Bulk sync complete: ${parts.join(', ')}.`;
}

function renderResults(bar: BarElements, snapshot: ReturnType<typeof getBulkSyncStateSnapshot>): void {
  // `threadIds` mirrors the live selection while `selecting`; a results list is
  // only meaningful once a batch has started (or finished).
  const hasRun =
    snapshot.phase === 'syncing' ||
    snapshot.phase === 'cancelling' ||
    snapshot.phase === 'complete';
  bar.results.hidden = !hasRun || snapshot.threadIds.length === 0;
  bar.resultsToggle.textContent = `${resultsExpanded ? 'Hide' : 'Show'} results (${
    snapshot.threadIds.length
  })`;
  bar.resultsToggle.setAttribute('aria-expanded', String(resultsExpanded));
  bar.resultsList.hidden = !resultsExpanded;

  const items: HTMLElement[] = [];
  for (const threadId of snapshot.threadIds) {
    const outcome = snapshot.results[threadId];
    const { status, label, truncated } = statusFor(
      outcome,
      snapshot.currentThreadId === threadId,
    );
    const item = document.createElement('li');
    item.className = 'jarvis-bulk-action-bar__result';
    item.setAttribute('data-status', status);
    if (truncated) item.setAttribute('data-truncated', 'true');
    const name = document.createElement('span');
    name.className = 'jarvis-bulk-action-bar__result-name';
    name.textContent = nameFor(threadId);
    const state = document.createElement('span');
    state.className = 'jarvis-bulk-action-bar__result-status';
    state.textContent = label;
    item.append(name, state);
    items.push(item);
  }
  bar.resultsList.replaceChildren(...items);
}

function liveMessage(snapshot: ReturnType<typeof getBulkSyncStateSnapshot>): string {
  if (noticeMessage) return noticeMessage;
  if (snapshot.phase === 'syncing') {
    const total = snapshot.threadIds.length;
    const completed =
      snapshot.counts.synced +
      snapshot.counts.skipped +
      snapshot.counts.failed +
      snapshot.counts.notAttempted;
    const current = snapshot.currentThreadId
      ? `: ${nameFor(snapshot.currentThreadId)}`
      : '';
    return `Syncing ${completed} of ${total}${current}`;
  }
  if (snapshot.phase === 'cancelling') {
    return 'Cancelling after the current conversation.';
  }
  if (snapshot.phase === 'complete') {
    return summaryFor(snapshot);
  }
  return '';
}

function render(): void {
  if (!started) return;
  const bar = ensureBar();
  const snapshot = getBulkSyncStateSnapshot();
  const href = document.location.href;
  const selectedCount = getSelectedThreadCount();
  const sessionActive = snapshot.phase !== 'idle';
  const running =
    snapshot.phase === 'syncing' || snapshot.phase === 'cancelling';
  const onMessaging = isLinkedInMessagingUrl(href);
  const onList = isMessagingListRoute(href);

  // The queue navigates to each thread while it runs, so the bar stays for any
  // messaging route during/after a batch. Outside messaging it disappears so a
  // summary is never left floating over the feed.
  const visible =
    onMessaging &&
    !isSelectionModeActive() &&
    (onList || sessionActive) &&
    (selectedCount > 0 || sessionActive);
  bar.bar.hidden = !visible;

  bar.count.textContent = `${selectedCount} selected`;
  bar.scope.disabled = running;
  bar.selectionActions.hidden = running;
  bar.selectAll.disabled = running;
  bar.deselect.disabled = running || selectedCount === 0;
  bar.sync.disabled = running || selectedCount === 0;

  bar.progress.hidden = !running;
  const total = snapshot.threadIds.length;
  const completed =
    snapshot.counts.synced +
    snapshot.counts.skipped +
    snapshot.counts.failed +
    snapshot.counts.notAttempted;
  bar.progressBar.setAttribute('aria-valuemax', String(total));
  bar.progressBar.setAttribute('aria-valuenow', String(completed));
  bar.progressBar.setAttribute(
    'aria-valuetext',
    `${completed} of ${total} conversations processed`,
  );
  bar.progressFill.style.width = total > 0 ? `${(completed / total) * 100}%` : '0%';
  bar.progressLabel.textContent = `${completed} / ${total}`;
  bar.current.textContent = snapshot.currentThreadId
    ? `Processing ${nameFor(snapshot.currentThreadId)}`
    : snapshot.phase === 'cancelling'
      ? 'Waiting for the current conversation…'
      : '';
  bar.cancel.disabled = snapshot.phase === 'cancelling';
  bar.cancel.textContent = snapshot.phase === 'cancelling' ? 'Cancelling…' : 'Cancel';

  bar.summary.hidden = snapshot.phase !== 'complete';
  bar.summaryText.textContent = summaryFor(snapshot);
  bar.retry.hidden = !(snapshot.phase === 'complete' && snapshot.counts.failed > 0);
  bar.retry.disabled = running || snapshot.counts.failed === 0;
  bar.retry.textContent = `Retry Failed (${snapshot.counts.failed})`;

  renderResults(bar, snapshot);

  bar.notice.hidden = noticeMessage === '';
  bar.notice.textContent = noticeMessage;
  bar.live.textContent = liveMessage(snapshot);
}

function beginBatch(result: BulkSyncStartResult): void {
  if (result.started) {
    resultsExpanded = false;
    threadNames.clear();
    noticeMessage = '';
  } else if (result.reason === 'running') {
    noticeMessage = 'A bulk sync is already running.';
  } else if (result.reason === 'single-thread-active') {
    noticeMessage = 'Finish the current single-conversation sync first.';
  } else if (result.reason === 'empty') {
    noticeMessage = 'Select at least one conversation first.';
  } else if (result.reason === 'no-failed-threads') {
    noticeMessage = 'There are no failed conversations to retry.';
  }
  render();
}

function handleBulkSyncEvent(event: Event): void {
  const detail = (event as CustomEvent<BulkSyncEvent>).detail;
  if (!detail) return;

  switch (detail.type) {
    case 'auth-check-started':
      noticeMessage = 'Checking the Google connection…';
      break;
    case 'auth-connected':
      noticeMessage = '';
      break;
    case 'auth-required':
      noticeMessage = detail.message;
      break;
    case 'batch-started':
      resultsExpanded = false;
      noticeMessage = '';
      break;
    case 'thread-started': {
      const name = detail.contactName?.trim() || rowTitle(detail.threadId);
      if (name) threadNames.set(detail.threadId, name);
      break;
    }
    case 'batch-cancelling':
      break;
    case 'batch-completed': {
      resultsExpanded = true;
      noticeMessage = '';
      // Successful and skipped threads are done; failed and not-attempted ones
      // stay selected so Retry Failed (and a manual retry) keeps its targets.
      const handled = detail.snapshot.threadIds.filter((threadId) => {
        const outcome = detail.snapshot.results[threadId];
        return outcome?.status === 'synced' || outcome?.status === 'skipped';
      });
      if (handled.length > 0) clearSyncedBulkSelection(handled);
      break;
    }
    case 'thread-finished':
      break;
  }
  render();
}

/** Start the floating bar and subscribe to selection, session and queue events. */
export function startBulkActionBar(): void {
  if (started) {
    render();
    return;
  }
  started = true;
  ensureStyles();
  unsubscribeSelection = subscribeToBulkSelection(() => render());
  unsubscribeSession = subscribeToBulkSession(() => render());
  document.addEventListener(BULK_SYNC_EVENT, handleBulkSyncEvent);
  render();
}

/** Remove the bar and every listener. */
export function stopBulkActionBar(): void {
  if (!started) return;
  started = false;
  unsubscribeSelection?.();
  unsubscribeSelection = null;
  unsubscribeSession?.();
  unsubscribeSession = null;
  document.removeEventListener(BULK_SYNC_EVENT, handleBulkSyncEvent);
  elements?.bar.remove();
  elements = null;
  removeStyles();
  resultsExpanded = false;
  noticeMessage = '';
  threadNames.clear();
  selectedScope = 'since-last-sync';
}

/** Re-render on SPA route changes; the bar hides outside LinkedIn messaging. */
export function syncBulkActionBarRoute(): void {
  if (!started) return;
  render();
}

/** Current scope chosen in the bar (exposed for tests and diagnostics). */
export function getBulkActionBarScope(): ScopeId {
  return selectedScope;
}
