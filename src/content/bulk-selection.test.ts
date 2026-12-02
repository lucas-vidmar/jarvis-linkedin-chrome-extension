// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearBulkSelection,
  clearSyncedBulkSelection,
  getSelectedThreadCount,
  getSelectedThreadIds,
  isLinkedInMessagingUrl,
  isMessagingListRoute,
  refreshBulkSelection,
  selectAllVisibleConversations,
  startBulkSelection,
  stopBulkSelection,
  subscribeToBulkSelection,
  syncBulkSelectionRoute,
} from '@/content/bulk-selection';
import {
  renderConversationList,
  resetDom,
  setDocumentUrl,
  type ConversationRowFixture,
} from '@/content/test-fixtures/linkedin-dom';

const LIST_URL = 'https://www.linkedin.com/messaging/';
const INBOX_URL = 'https://www.linkedin.com/messaging/inbox/';
const THREAD_URL = 'https://www.linkedin.com/messaging/thread/2-one/';
const ROW_SELECTOR = '[data-jarvis-bulk-row]';
const CHECKBOX_SELECTOR = '[data-jarvis-bulk-checkbox]';
const TOOLBAR_SELECTOR = '[data-jarvis-bulk-toolbar]';

function mountList(rows: ConversationRowFixture[]): void {
  document.body.innerHTML = renderConversationList(rows);
}

function mountDefaultList(): void {
  mountList([
    { threadId: '2-one', contactName: 'Ada Lovelace' },
    { threadId: '2-two', contactName: 'Grace Hopper' },
    { threadId: '2-three', contactName: 'Katherine Johnson' },
  ]);
}

function rowFor(threadId: string): HTMLElement {
  const link = document.querySelector<HTMLAnchorElement>(
    `a[href*="/messaging/thread/${encodeURIComponent(threadId)}/"]`,
  );
  if (!link) throw new Error(`missing fixture row for ${threadId}`);
  return link.closest<HTMLElement>('li') ?? link;
}

function checkboxFor(threadId: string): HTMLInputElement {
  const wrapper = rowFor(threadId).querySelector<HTMLElement>(CHECKBOX_SELECTOR);
  const input = wrapper?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`missing checkbox for ${threadId}`);
  return input;
}

function allCheckboxes(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>(`${CHECKBOX_SELECTOR} input`));
}

function click(target: Element, shiftKey = false): MouseEvent {
  const event = new MouseEvent('click', {
    bubbles: true,
    cancelable: true,
    shiftKey,
  });
  target.dispatchEvent(event);
  return event;
}

async function flushControlledState(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function press(target: Element, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function toolbarButton(attribute: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[${attribute}]`);
  if (!button) throw new Error(`missing toolbar button ${attribute}`);
  return button;
}

describe('messaging route detection', () => {
  it('recognizes messaging URLs and rejects non-LinkedIn or non-messaging URLs', () => {
    expect(isLinkedInMessagingUrl('https://www.linkedin.com/messaging/')).toBe(true);
    expect(isLinkedInMessagingUrl('https://www.linkedin.com/messaging/thread/2-one/')).toBe(true);
    expect(isLinkedInMessagingUrl('https://www.linkedin.com/feed/')).toBe(false);
    expect(isLinkedInMessagingUrl('https://example.com/messaging/')).toBe(false);
    expect(isLinkedInMessagingUrl('not a url')).toBe(false);
  });

  it('treats inbox/filter routes as lists and thread/compose routes as non-lists', () => {
    expect(isMessagingListRoute('https://www.linkedin.com/messaging')).toBe(true);
    expect(isMessagingListRoute('https://www.linkedin.com/messaging/')).toBe(true);
    expect(isMessagingListRoute(INBOX_URL)).toBe(true);
    expect(isMessagingListRoute('https://www.linkedin.com/messaging/archived/')).toBe(true);
    expect(isMessagingListRoute('https://www.linkedin.com/messaging/?filter=spam')).toBe(true);
    expect(isMessagingListRoute(THREAD_URL)).toBe(false);
    expect(isMessagingListRoute('https://www.linkedin.com/messaging/compose/')).toBe(false);
    expect(isMessagingListRoute('https://www.linkedin.com/messaging/new')).toBe(false);
  });
});

describe('bulk selection checkboxes', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  afterEach(() => {
    stopBulkSelection();
    resetDom(LIST_URL);
  });

  it('injects one checkbox per rendered row and extracts the thread id', () => {
    mountDefaultList();
    startBulkSelection();

    expect(allCheckboxes()).toHaveLength(3);
    expect(checkboxFor('2-one').getAttribute('aria-label')).toBe(
      'Select conversation with Ada Lovelace',
    );

    const wrappers = Array.from(document.querySelectorAll<HTMLElement>(CHECKBOX_SELECTOR));
    expect(wrappers.map((wrapper) => wrapper.getAttribute('data-jarvis-thread-id'))).toEqual([
      '2-one',
      '2-two',
      '2-three',
    ]);
    expect(document.querySelectorAll(TOOLBAR_SELECTOR)).toHaveLength(1);
    expect(document.querySelector<HTMLElement>(ROW_SELECTOR)?.classList.contains('jarvis-bulk-row')).toBe(
      true,
    );
  });

  it('does not add duplicate checkboxes when the observer runs repeatedly', () => {
    mountDefaultList();
    startBulkSelection();
    refreshBulkSelection();
    refreshBulkSelection();

    expect(allCheckboxes()).toHaveLength(3);

    const firstRow = rowFor('2-one');
    const duplicate = document.createElement('span');
    duplicate.setAttribute('data-jarvis-bulk-checkbox', '');
    duplicate.innerHTML = '<input type="checkbox">';
    firstRow.appendChild(duplicate);
    refreshBulkSelection();

    expect(rowFor('2-one').querySelectorAll(CHECKBOX_SELECTOR)).toHaveLength(1);
  });

  it('selects and clears a conversation from its checkbox', async () => {
    mountDefaultList();
    startBulkSelection();

    click(checkboxFor('2-one'));
    await flushControlledState();
    expect(checkboxFor('2-one').checked).toBe(true);
    expect(getSelectedThreadIds()).toEqual(['2-one']);
    expect(getSelectedThreadCount()).toBe(1);
    expect(rowFor('2-one').classList.contains('jarvis-bulk-row--selected')).toBe(true);
    expect(document.querySelector('.jarvis-bulk-toolbar__count')?.textContent).toBe('1 selected');

    click(checkboxFor('2-one'));
    await flushControlledState();
    expect(checkboxFor('2-one').checked).toBe(false);
    expect(getSelectedThreadIds()).toEqual([]);
    expect(rowFor('2-one').classList.contains('jarvis-bulk-row--selected')).toBe(false);
  });

  it('suppresses the row click and default navigation when a checkbox is clicked', () => {
    mountDefaultList();
    startBulkSelection();

    const row = rowFor('2-one');
    const anchor = row.querySelector<HTMLAnchorElement>('a')!;
    const rowClicks = vi.fn();
    const anchorClicks = vi.fn();
    row.addEventListener('click', rowClicks);
    anchor.addEventListener('click', anchorClicks);

    const event = click(checkboxFor('2-one'));

    expect(event.defaultPrevented).toBe(true);
    expect(rowClicks).not.toHaveBeenCalled();
    expect(anchorClicks).not.toHaveBeenCalled();
    expect(getSelectedThreadCount()).toBe(1);

    click(row.querySelector('h3')!);
    expect(rowClicks).toHaveBeenCalledTimes(1);
    expect(anchorClicks).toHaveBeenCalledTimes(1);
    expect(getSelectedThreadCount()).toBe(1);
  });

  it('suppresses clicks when the conversation row itself is the anchor', () => {
    document.body.innerHTML = `<div class="msg-conversations-container">
      <ul class="msg-conversations-container__conversations-list">
        <a class="msg-conversation-listitem__link" href="${THREAD_URL}">Ada Lovelace</a>
      </ul>
    </div>`;
    startBulkSelection();

    const anchor = document.querySelector<HTMLAnchorElement>('a')!;
    const anchorClicks = vi.fn();
    anchor.addEventListener('click', anchorClicks);

    click(checkboxFor('2-one'));

    expect(anchorClicks).not.toHaveBeenCalled();
    expect(getSelectedThreadIds()).toEqual(['2-one']);
  });

  it('toggles with Space and Enter and supports keyboard-only selection', () => {
    mountDefaultList();
    startBulkSelection();

    const space = press(checkboxFor('2-one'), ' ');
    expect(space.defaultPrevented).toBe(true);
    expect(getSelectedThreadIds()).toEqual(['2-one']);

    press(checkboxFor('2-one'), 'Enter');
    expect(getSelectedThreadIds()).toEqual([]);

    press(checkboxFor('2-two'), 'a');
    expect(getSelectedThreadIds()).toEqual([]);
  });

  it('supports Shift+Click ranges over currently rendered rows', async () => {
    mountDefaultList();
    startBulkSelection();

    click(checkboxFor('2-one'));
    click(checkboxFor('2-three'), true);
    await flushControlledState();
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-two', '2-three']);
    expect(allCheckboxes().every((input) => input.checked)).toBe(true);

    click(checkboxFor('2-three'), true);
    await flushControlledState();
    expect(getSelectedThreadIds()).toEqual([]);
    expect(allCheckboxes().every((input) => !input.checked)).toBe(true);
  });

  it('falls back to a single toggle when the range anchor is not rendered', () => {
    mountDefaultList();
    startBulkSelection();

    click(checkboxFor('2-one'));
    document.body.innerHTML = renderConversationList([
      { threadId: '2-three', contactName: 'Katherine Johnson' },
    ]);
    refreshBulkSelection();

    click(checkboxFor('2-three'), true);
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-three']);
  });

  it('selects all visible rows and ignores hidden rows', () => {
    mountList([
      { threadId: '2-one', contactName: 'Ada Lovelace' },
      { threadId: '2-two', contactName: 'Grace Hopper', hidden: true },
      { threadId: '2-three', contactName: 'Katherine Johnson' },
    ]);
    startBulkSelection();

    toolbarButton('data-jarvis-bulk-select-all').click();

    expect(getSelectedThreadIds()).toEqual(['2-one', '2-three']);
    expect(checkboxFor('2-one').checked).toBe(true);
    expect(checkboxFor('2-three').checked).toBe(true);
    expect(getSelectedThreadCount()).toBe(2);
    expect(toolbarButton('data-jarvis-bulk-deselect').disabled).toBe(false);

    toolbarButton('data-jarvis-bulk-deselect').click();
    expect(getSelectedThreadIds()).toEqual([]);
    expect(document.querySelector('.jarvis-bulk-toolbar__count')?.textContent).toBe('0 selected');
  });

  it('keeps selection when rows are re-rendered and applies it to new nodes', async () => {
    mountDefaultList();
    startBulkSelection();

    click(checkboxFor('2-one'));
    click(checkboxFor('2-three'));
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-three']);

    document.body.innerHTML = renderConversationList([
      { threadId: '2-one', contactName: 'Ada Lovelace' },
      { threadId: '2-two', contactName: 'Grace Hopper' },
      { threadId: '2-three', contactName: 'Katherine Johnson' },
    ]);

    await vi.waitFor(() => {
      expect(allCheckboxes()).toHaveLength(3);
      expect(checkboxFor('2-one').checked).toBe(true);
      expect(checkboxFor('2-two').checked).toBe(false);
      expect(checkboxFor('2-three').checked).toBe(true);
    });
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-three']);
  });

  it('attaches a checkbox to rows added after startup', async () => {
    mountDefaultList();
    startBulkSelection();
    click(checkboxFor('2-two'));

    document
      .querySelector('.msg-conversations-container__conversations-list')!
      .insertAdjacentHTML(
        'beforeend',
        `<li class="msg-conversation-listitem"><a class="msg-conversation-listitem__link" href="https://www.linkedin.com/messaging/thread/2-four/"><h3 class="msg-conversation-listitem__participant-names">Dorothy Vaughan</h3></a></li>`,
      );

    await vi.waitFor(() => {
      expect(allCheckboxes()).toHaveLength(4);
      expect(checkboxFor('2-four').checked).toBe(false);
    });
    expect(checkboxFor('2-two').checked).toBe(true);
    expect(getSelectedThreadIds()).toEqual(['2-two']);
  });

  it('updates a recycled row to its new thread id without duplicating controls', () => {
    mountDefaultList();
    startBulkSelection();
    click(checkboxFor('2-one'));

    const row = rowFor('2-one');
    row.querySelector('a')!.setAttribute(
      'href',
      'https://www.linkedin.com/messaging/thread/2-recycled/',
    );
    refreshBulkSelection();

    const wrapper = row.querySelector<HTMLElement>(CHECKBOX_SELECTOR)!;
    const input = wrapper.querySelector<HTMLInputElement>('input')!;
    expect(row.querySelectorAll(CHECKBOX_SELECTOR)).toHaveLength(1);
    expect(wrapper.getAttribute('data-jarvis-thread-id')).toBe('2-recycled');
    expect(input.checked).toBe(false);
    expect(getSelectedThreadIds()).toEqual(['2-one']);
  });

  it('marks group rows without excluding them from selection', () => {
    mountList([{ threadId: '2-group', title: 'Ada Lovelace, Grace Hopper' }]);
    startBulkSelection();

    const row = rowFor('2-group');
    expect(row.getAttribute('data-jarvis-bulk-group')).toBe('true');
    expect(checkboxFor('2-group').getAttribute('aria-label')).toBe(
      'Select conversation with Ada Lovelace, Grace Hopper (group conversation)',
    );

    click(checkboxFor('2-group'));
    expect(getSelectedThreadIds()).toEqual(['2-group']);
  });

  it('notifies subscribers with the selected ids and count', () => {
    mountDefaultList();
    startBulkSelection();
    const listener = vi.fn();
    const unsubscribe = subscribeToBulkSelection(listener);

    click(checkboxFor('2-two'));

    expect(listener).toHaveBeenLastCalledWith({ threadIds: ['2-two'], count: 1 });
    unsubscribe();
    click(checkboxFor('2-three'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('removes only successfully synced threads so failures stay selected', () => {
    mountDefaultList();
    startBulkSelection();
    selectAllVisibleConversations();
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-two', '2-three']);

    clearSyncedBulkSelection(['2-one', '2-three']);

    expect(getSelectedThreadIds()).toEqual(['2-two']);
    expect(checkboxFor('2-two').checked).toBe(true);
    expect(checkboxFor('2-one').checked).toBe(false);
  });
});

describe('bulk selection lifecycle', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  afterEach(() => {
    stopBulkSelection();
    resetDom(LIST_URL);
  });

  it('clears selection and removes list UI when leaving /messaging', () => {
    mountDefaultList();
    startBulkSelection();
    click(checkboxFor('2-one'));
    expect(getSelectedThreadCount()).toBe(1);

    setDocumentUrl('https://www.linkedin.com/feed/');
    syncBulkSelectionRoute();

    expect(getSelectedThreadCount()).toBe(0);
    expect(document.querySelectorAll(CHECKBOX_SELECTOR)).toHaveLength(0);
    expect(document.querySelector(TOOLBAR_SELECTOR)).toBeNull();
  });

  it('keeps selection while an open thread hides the list UI, then reapplies it', async () => {
    mountDefaultList();
    startBulkSelection();
    click(checkboxFor('2-one'));

    setDocumentUrl(THREAD_URL);
    syncBulkSelectionRoute();
    expect(getSelectedThreadIds()).toEqual(['2-one']);
    expect(document.querySelectorAll(CHECKBOX_SELECTOR)).toHaveLength(0);
    expect(document.querySelector(TOOLBAR_SELECTOR)).toBeNull();

    setDocumentUrl(INBOX_URL);
    syncBulkSelectionRoute();
    await vi.waitFor(() => {
      expect(allCheckboxes()).toHaveLength(3);
      expect(checkboxFor('2-one').checked).toBe(true);
    });
    expect(getSelectedThreadIds()).toEqual(['2-one']);
  });

  it('clears the selection through the public API', () => {
    mountDefaultList();
    startBulkSelection();
    selectAllVisibleConversations();
    clearBulkSelection();

    expect(getSelectedThreadIds()).toEqual([]);
    expect(allCheckboxes().every((input) => !input.checked)).toBe(true);
  });

  it('is safe to start twice and stop before starting', () => {
    stopBulkSelection();
    mountDefaultList();
    startBulkSelection();
    startBulkSelection();

    expect(allCheckboxes()).toHaveLength(3);
    expect(document.querySelectorAll(TOOLBAR_SELECTOR)).toHaveLength(1);
  });
});
