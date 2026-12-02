import {
  findConversationListRows,
  findConversationRowMount,
  getConversationRowTitle,
  isGroupConversationRow,
  readConversationRow,
  type ConversationListRow,
} from '@/content/conversation-list';
import { SELECTORS } from '@/content/selectors';

/**
 * Conversation-list selection for bulk sync.
 *
 * Selection is stored as thread ids, never DOM nodes, so it survives
 * virtualized scrolling and LinkedIn re-renders. The module owns a single
 * MutationObserver and reuses existing checkboxes instead of appending new
 * ones on every pass. It only mounts UI on the messaging list; while the user
 * is inside `/messaging/*` (for example an open thread) the selection is kept
 * so returning to the list shows the same checked rows.
 */

const STYLE_ELEMENT_ID = 'jarvis-bulk-selection-styles';
const CHECKBOX_ATTRIBUTE = 'data-jarvis-bulk-checkbox';
const TOOLBAR_ATTRIBUTE = 'data-jarvis-bulk-toolbar';
const UI_ATTRIBUTE = 'data-jarvis-bulk-ui';
const ROW_ATTRIBUTE = 'data-jarvis-bulk-row';
const THREAD_ATTRIBUTE = 'data-jarvis-thread-id';
const GROUP_ATTRIBUTE = 'data-jarvis-bulk-group';
const ROW_CLASS = 'jarvis-bulk-row';
const ROW_SELECTED_CLASS = 'jarvis-bulk-row--selected';
const SELECTION_CHANGE_EVENT = 'jarvis:bulk-selection-change';
const REFRESH_DEBOUNCE_MS = 100;

const CHECKBOX_SELECTOR = `[${CHECKBOX_ATTRIBUTE}]`;
const TOOLBAR_SELECTOR = `[${TOOLBAR_ATTRIBUTE}]`;
const ROW_SELECTOR = `[${ROW_ATTRIBUTE}]`;

const LINKEDIN_HOSTS = new Set(['www.linkedin.com', 'linkedin.com']);
const NON_LIST_SEGMENTS = new Set(['thread', 'compose', 'new']);

type RouteState = 'none' | 'messaging' | 'list';

export interface BulkSelectionSnapshot {
  /** Selected thread ids in selection order. */
  threadIds: string[];
  count: number;
}

export type BulkSelectionListener = (snapshot: BulkSelectionSnapshot) => void;

const selectedThreadIds = new Set<string>();
const listeners = new Set<BulkSelectionListener>();

let started = false;
let routeState: RouteState = 'none';
let anchorThreadId: string | null = null;
let observer: MutationObserver | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let documentListenersAttached = false;

/** True for any LinkedIn Messaging URL, including an open thread. */
export function isLinkedInMessagingUrl(href: string): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (!LINKEDIN_HOSTS.has(url.hostname)) return false;
  return url.pathname.split('/').filter(Boolean)[0] === 'messaging';
}

/**
 * True for the conversation-list routes: `/messaging/`, `/messaging/inbox/`
 * and LinkedIn's filter variants. Thread and compose views are inside
 * `/messaging/*` but are not lists, so they keep the selection and drop the UI.
 */
export function isMessagingListRoute(href: string): boolean {
  if (!isLinkedInMessagingUrl(href)) return false;
  const segments = new URL(href).pathname.split('/').filter(Boolean);
  if (segments.length <= 1) return true;
  return !NON_LIST_SEGMENTS.has(segments[1]!.toLowerCase());
}

function snapshot(): BulkSelectionSnapshot {
  const threadIds = Array.from(selectedThreadIds);
  return { threadIds, count: threadIds.length };
}

function notifySelectionChanged(): void {
  const value = snapshot();
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch {
      // A consumer error must not stop checkbox rendering.
    }
  }
  if (typeof document !== 'undefined') {
    document.dispatchEvent(
      new CustomEvent<BulkSelectionSnapshot>(SELECTION_CHANGE_EVENT, { detail: value }),
    );
  }
}

export function subscribeToBulkSelection(listener: BulkSelectionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSelectedThreadIds(): string[] {
  return Array.from(selectedThreadIds);
}

export function getSelectedThreadCount(): number {
  return selectedThreadIds.size;
}

function ensureStyles(): void {
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
.${ROW_CLASS} {
  position: relative;
}
.${ROW_CLASS}.${ROW_SELECTED_CLASS} {
  background-color: rgba(10, 102, 194, 0.08);
}
.jarvis-bulk-checkbox {
  position: absolute;
  top: 50%;
  left: 6px;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  background: rgba(255, 255, 255, 0.92);
  border-radius: 4px;
  transform: translateY(-50%);
}
.jarvis-bulk-checkbox__input {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
  accent-color: #0a66c2;
}
.jarvis-bulk-checkbox__input:focus-visible {
  outline: 2px solid #444ce7 !important;
  outline-offset: 2px !important;
}
.jarvis-bulk-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px;
  font-family: inherit;
  font-size: 13px;
  line-height: 18px;
  color: #191919;
  border-bottom: 1px solid #e9e9e9;
}
.jarvis-bulk-toolbar__count {
  margin-right: auto;
  font-weight: 600;
}
.jarvis-bulk-toolbar__button {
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
.jarvis-bulk-toolbar__button:hover:not(:disabled) {
  background: #f3f2ef;
}
.jarvis-bulk-toolbar__button:focus-visible {
  outline: 2px solid #444ce7 !important;
  outline-offset: 1px !important;
}
.jarvis-bulk-toolbar__button:disabled {
  color: #666666;
  opacity: 0.5;
  cursor: not-allowed;
}
`;
  document.head.appendChild(style);
}

function removeStyles(): void {
  document.getElementById(STYLE_ELEMENT_ID)?.remove();
}

function buildCheckboxLabel(row: HTMLElement, group: boolean): string {
  const name = getConversationRowTitle(row);
  const base = name ? `Select conversation with ${name}` : 'Select conversation';
  return group ? `${base} (group conversation)` : base;
}

function insertCheckbox(row: HTMLElement, wrapper: HTMLElement): void {
  const mount = findConversationRowMount(row);
  const host = mount.parentElement;
  if (mount !== row && host !== null && row.contains(host)) {
    host.insertBefore(wrapper, mount);
    return;
  }
  row.insertBefore(wrapper, row.firstChild);
}

function createCheckbox(): HTMLElement {
  const wrapper = document.createElement('span');
  wrapper.className = 'jarvis-bulk-checkbox';
  wrapper.setAttribute(CHECKBOX_ATTRIBUTE, '');
  wrapper.setAttribute(UI_ATTRIBUTE, '');

  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'jarvis-bulk-checkbox__input';
  wrapper.appendChild(input);

  return wrapper;
}

interface RowCheckbox {
  wrapper: HTMLElement;
  input: HTMLInputElement;
}

function ensureRowCheckbox(info: ConversationListRow): RowCheckbox {
  const { row, threadId } = info;
  row.classList.add(ROW_CLASS);
  row.setAttribute(ROW_ATTRIBUTE, '');
  row.setAttribute(THREAD_ATTRIBUTE, threadId);

  const group = isGroupConversationRow(row);
  if (group) {
    row.setAttribute(GROUP_ATTRIBUTE, 'true');
  } else {
    row.removeAttribute(GROUP_ATTRIBUTE);
  }

  // Reusing the first checkbox and removing duplicates keeps repeated
  // MutationObserver passes from stacking overlays on a recycled row.
  const existing = Array.from(row.querySelectorAll<HTMLElement>(CHECKBOX_SELECTOR));
  let wrapper = existing.shift() ?? null;
  for (const duplicate of existing) duplicate.remove();
  if (!wrapper) {
    wrapper = createCheckbox();
    insertCheckbox(row, wrapper);
  }

  wrapper.setAttribute(THREAD_ATTRIBUTE, threadId);
  const input = wrapper.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) {
    throw new Error('bulk-selection checkbox lost its input');
  }

  const label = buildCheckboxLabel(row, group);
  if (input.getAttribute('aria-label') !== label) {
    input.setAttribute('aria-label', label);
  }
  if (input.title !== label) {
    input.title = label;
  }
  const checked = selectedThreadIds.has(threadId);
  if (input.checked !== checked) input.checked = checked;
  row.classList.toggle(ROW_SELECTED_CLASS, checked);

  return { wrapper, input };
}

function applySelectionToRenderedRows(): void {
  for (const info of findConversationListRows(document)) {
    ensureRowCheckbox(info);
  }

  // A row whose link no longer points at a concrete thread must not keep a
  // stale checkbox. Hidden/filtered rows are still valid and keep theirs.
  for (const row of document.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    if (readConversationRow(row) !== null) continue;
    removeRowUi(row);
  }
}

function removeRowUi(row: HTMLElement): void {
  row.querySelectorAll(CHECKBOX_SELECTOR).forEach((checkbox) => checkbox.remove());
  row.classList.remove(ROW_CLASS, ROW_SELECTED_CLASS);
  row.removeAttribute(ROW_ATTRIBUTE);
  row.removeAttribute(THREAD_ATTRIBUTE);
  row.removeAttribute(GROUP_ATTRIBUTE);
}

function findToolbarHost(): HTMLElement | null {
  for (const selector of SELECTORS.conversationListContainers) {
    const container = document.querySelector<HTMLElement>(selector);
    if (!container) continue;
    // The most specific container is the <ul>; the toolbar belongs beside it,
    // not inside it.
    if (container.tagName === 'UL' || container.getAttribute('role') === 'list') {
      return container.parentElement ?? container;
    }
    return container;
  }
  return null;
}

function createButton(label: string, attribute: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'jarvis-bulk-toolbar__button';
  button.textContent = label;
  button.setAttribute(attribute, '');
  return button;
}

function createToolbar(): HTMLElement {
  const toolbar = document.createElement('div');
  toolbar.className = 'jarvis-bulk-toolbar';
  toolbar.setAttribute(TOOLBAR_ATTRIBUTE, '');
  toolbar.setAttribute(UI_ATTRIBUTE, '');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Bulk conversation selection');

  const count = document.createElement('span');
  count.className = 'jarvis-bulk-toolbar__count';
  count.setAttribute('aria-live', 'polite');
  count.setAttribute('aria-atomic', 'true');
  toolbar.appendChild(count);

  const selectAll = createButton('Select all visible', 'data-jarvis-bulk-select-all');
  selectAll.addEventListener('click', () => selectAllVisibleConversations());
  toolbar.appendChild(selectAll);

  const deselect = createButton('Deselect all', 'data-jarvis-bulk-deselect');
  deselect.addEventListener('click', () => clearBulkSelection());
  toolbar.appendChild(deselect);

  return toolbar;
}

function ensureToolbar(): HTMLElement | null {
  const host = findToolbarHost();
  if (!host) return null;

  const toolbars = Array.from(document.querySelectorAll<HTMLElement>(TOOLBAR_SELECTOR));
  let toolbar = toolbars.shift() ?? null;
  for (const duplicate of toolbars) duplicate.remove();
  if (!toolbar) toolbar = createToolbar();

  if (toolbar.parentElement !== host) {
    host.insertBefore(toolbar, host.firstChild);
  }
  return toolbar;
}

function updateToolbar(): void {
  const toolbar = document.querySelector<HTMLElement>(TOOLBAR_SELECTOR);
  if (!toolbar) return;

  const visibleRows = findConversationListRows(document).length;
  toolbar.hidden = visibleRows === 0 && selectedThreadIds.size === 0;

  const count = toolbar.querySelector<HTMLElement>('.jarvis-bulk-toolbar__count');
  if (count) {
    const next = `${selectedThreadIds.size} selected`;
    if (count.textContent !== next) count.textContent = next;
  }

  const selectAll = toolbar.querySelector<HTMLButtonElement>('[data-jarvis-bulk-select-all]');
  if (selectAll) selectAll.disabled = visibleRows === 0;
  const deselect = toolbar.querySelector<HTMLButtonElement>('[data-jarvis-bulk-deselect]');
  if (deselect) deselect.disabled = selectedThreadIds.size === 0;
}

function applyAndNotify(): void {
  if (routeState === 'list') {
    applySelectionToRenderedRows();
    ensureToolbar();
    updateToolbar();
  }
  notifySelectionChanged();
}

function setThreadSelected(threadId: string, next: boolean): boolean {
  if (next === selectedThreadIds.has(threadId)) return false;
  if (next) {
    selectedThreadIds.add(threadId);
  } else {
    selectedThreadIds.delete(threadId);
  }
  return true;
}

function activateThread(threadId: string, shiftKey: boolean): void {
  if (shiftKey && anchorThreadId !== null && anchorThreadId !== threadId) {
    const renderedIds = findConversationListRows(document).map((row) => row.threadId);
    const anchorIndex = renderedIds.indexOf(anchorThreadId);
    const targetIndex = renderedIds.indexOf(threadId);
    if (anchorIndex !== -1 && targetIndex !== -1) {
      const next = !selectedThreadIds.has(threadId);
      const start = Math.min(anchorIndex, targetIndex);
      const end = Math.max(anchorIndex, targetIndex);
      let changed = false;
      for (let index = start; index <= end; index += 1) {
        const id = renderedIds[index]!;
        if (setThreadSelected(id, next)) changed = true;
      }
      if (changed) applyAndNotify();
      return;
    }
  }

  const changed = setThreadSelected(threadId, !selectedThreadIds.has(threadId));
  anchorThreadId = threadId;
  if (changed) applyAndNotify();
}

function checkboxWrapperFor(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(CHECKBOX_SELECTOR);
}

function activateFromCheckbox(wrapper: HTMLElement, shiftKey: boolean): void {
  const threadId = wrapper.getAttribute(THREAD_ATTRIBUTE);
  if (!threadId) return;
  const input = wrapper.querySelector<HTMLInputElement>('input[type="checkbox"]');
  input?.focus({ preventScroll: true });
  activateThread(threadId, shiftKey);
  // Some DOM implementations still apply the native checkbox default after a
  // prevented click. Reassert the controlled property once the event (and any
  // synthetic default) has completed.
  queueMicrotask(() => {
    if (routeState === 'list') applySelectionToRenderedRows();
  });
}

const onGuardedPointerEvent = (event: Event): void => {
  const wrapper = checkboxWrapperFor(event.target);
  if (!wrapper) return;
  // Capture-phase preventDefault is required because the row is often an
  // anchor: stopping propagation alone does not cancel its default navigation.
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.type === 'click') {
    activateFromCheckbox(wrapper, (event as MouseEvent).shiftKey === true);
  }
};

const onGuardedKeyDown = (event: KeyboardEvent): void => {
  const wrapper = checkboxWrapperFor(event.target);
  if (!wrapper) return;
  if (event.key !== ' ' && event.key !== 'Enter') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.repeat) return;
  activateFromCheckbox(wrapper, event.shiftKey === true);
};

const GUARDED_EVENT_TYPES = ['pointerdown', 'mousedown', 'click'] as const;

function attachDocumentListeners(): void {
  if (documentListenersAttached) return;
  documentListenersAttached = true;
  for (const type of GUARDED_EVENT_TYPES) {
    document.addEventListener(type, onGuardedPointerEvent, true);
  }
  document.addEventListener('keydown', onGuardedKeyDown, true);
}

function detachDocumentListeners(): void {
  if (!documentListenersAttached) return;
  documentListenersAttached = false;
  for (const type of GUARDED_EVENT_TYPES) {
    document.removeEventListener(type, onGuardedPointerEvent, true);
  }
  document.removeEventListener('keydown', onGuardedKeyDown, true);
}

/** Select every conversation currently rendered in the list. */
export function selectAllVisibleConversations(): void {
  let changed = false;
  for (const row of findConversationListRows(document)) {
    if (setThreadSelected(row.threadId, true)) changed = true;
  }
  anchorThreadId = null;
  if (changed) applyAndNotify();
  else updateToolbar();
}

/** Clear the entire selection (the toolbar's Deselect all). */
export function clearBulkSelection(): void {
  const changed = selectedThreadIds.size > 0;
  selectedThreadIds.clear();
  anchorThreadId = null;
  if (changed) applyAndNotify();
  else updateToolbar();
}

/**
 * Remove ids that a batch synced successfully. Failed threads are deliberately
 * left in the set so the caller can retry them.
 */
export function clearSyncedBulkSelection(syncedThreadIds: Iterable<string>): void {
  let changed = false;
  for (const threadId of syncedThreadIds) {
    if (selectedThreadIds.delete(threadId)) changed = true;
  }
  if (changed) applyAndNotify();
  else updateToolbar();
}

function unmountListUi(): void {
  if (refreshTimer !== undefined) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
  observer?.disconnect();
  try {
    document.querySelectorAll(CHECKBOX_SELECTOR).forEach((checkbox) => checkbox.remove());
    document.querySelectorAll(TOOLBAR_SELECTOR).forEach((toolbar) => toolbar.remove());
    document.querySelectorAll<HTMLElement>(ROW_SELECTOR).forEach(removeRowUi);
    removeStyles();
  } finally {
    observeDocument();
  }
}

function observeDocument(): void {
  if (!started || observer === null) return;
  const root = document.body ?? document.documentElement;
  if (!root) return;
  observer.observe(root, { childList: true, subtree: true });
}

function scheduleRefresh(): void {
  if (!started || routeState !== 'list' || refreshTimer !== undefined) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    if (started && routeState === 'list') refreshBulkSelection();
  }, REFRESH_DEBOUNCE_MS);
}

/**
 * Synchronously reconcile the DOM with the selected id set. Exposed so the
 * batch queue can force a pass after programmatic navigation; normal row
 * churn is handled by the observer.
 */
export function refreshBulkSelection(): void {
  if (!started || routeState !== 'list') return;
  observer?.disconnect();
  try {
    applySelectionToRenderedRows();
    ensureToolbar();
    updateToolbar();
  } finally {
    observeDocument();
  }
}

function mountListUi(): void {
  ensureStyles();
  refreshBulkSelection();
}

/**
 * Route the module for the current URL. Called at startup and after SPA URL
 * changes. Leaving `/messaging/*` clears selection; moving between the list and
 * an open thread only hides the list UI and keeps the selected ids.
 */
export function syncBulkSelectionRoute(href: string = document.location.href): void {
  if (!started) return;
  const next: RouteState = !isLinkedInMessagingUrl(href)
    ? 'none'
    : isMessagingListRoute(href)
      ? 'list'
      : 'messaging';
  if (next === routeState) return;
  routeState = next;

  if (next === 'none') {
    const hadSelection = selectedThreadIds.size > 0;
    selectedThreadIds.clear();
    anchorThreadId = null;
    unmountListUi();
    if (hadSelection) notifySelectionChanged();
    return;
  }

  if (next === 'messaging') {
    unmountListUi();
    return;
  }

  mountListUi();
}

/** Start observing conversation rows. Safe to call more than once. */
export function startBulkSelection(): void {
  if (started) {
    syncBulkSelectionRoute();
    return;
  }
  started = true;
  attachDocumentListeners();
  observer = new MutationObserver(() => {
    scheduleRefresh();
  });
  observeDocument();
  syncBulkSelectionRoute();
}

/** Stop observing, remove all extension UI, and clear the selection. */
export function stopBulkSelection(): void {
  if (!started) return;
  started = false;
  routeState = 'none';
  detachDocumentListeners();
  observer?.disconnect();
  observer = null;
  if (refreshTimer !== undefined) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
  document.querySelectorAll(CHECKBOX_SELECTOR).forEach((checkbox) => checkbox.remove());
  document.querySelectorAll(TOOLBAR_SELECTOR).forEach((toolbar) => toolbar.remove());
  document.querySelectorAll<HTMLElement>(ROW_SELECTOR).forEach(removeRowUi);
  removeStyles();
  selectedThreadIds.clear();
  anchorThreadId = null;
}
