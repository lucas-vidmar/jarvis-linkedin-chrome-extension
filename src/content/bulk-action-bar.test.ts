// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  startBulkActionBar,
  stopBulkActionBar,
  syncBulkActionBarRoute,
} from '@/content/bulk-action-bar';
import {
  getSelectedThreadIds,
  startBulkSelection,
  stopBulkSelection,
} from '@/content/bulk-selection';
import { dispatchBulkSession } from '@/content/bulk-session';
import {
  BULK_SYNC_EVENT,
  type BulkSyncEvent,
  type BulkThreadOutcome,
} from '@/content/bulk-sync-types';
import { getBulkSyncStateSnapshot, resetBulkSyncRuntime } from '@/content/bulk-sync-queue';
import {
  flushMicrotasks,
  renderConversationList,
  resetDom,
  setDocumentUrl,
} from '@/content/test-fixtures/linkedin-dom';

const LIST_URL = 'https://www.linkedin.com/messaging/';
const THREAD_URL = 'https://www.linkedin.com/messaging/thread/2-one/';
const BAR_SELECTOR = '[data-jarvis-bulk-action-bar]';
const CHECKBOX_SELECTOR = '[data-jarvis-bulk-checkbox]';

function mountList(): void {
  document.body.innerHTML = renderConversationList([
    { threadId: '2-one', contactName: 'Ada Lovelace' },
    { threadId: '2-two', contactName: 'Grace Hopper' },
    { threadId: '2-three', contactName: 'Katherine Johnson' },
  ]);
}

function bar(): HTMLElement {
  const element = document.querySelector<HTMLElement>(BAR_SELECTOR);
  if (!element) throw new Error('missing bulk action bar');
  return element;
}

function query<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
}

function checkboxFor(threadId: string): HTMLInputElement {
  const link = document.querySelector<HTMLAnchorElement>(
    `a[href*="/messaging/thread/${encodeURIComponent(threadId)}/"]`,
  );
  const row = link?.closest<HTMLElement>('li');
  const input = row?.querySelector<HTMLInputElement>(
    `${CHECKBOX_SELECTOR} input[type="checkbox"]`,
  );
  if (!input) throw new Error(`missing checkbox for ${threadId}`);
  return input;
}

function click(target: Element): void {
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function emit(event: BulkSyncEvent): void {
  document.dispatchEvent(new CustomEvent<BulkSyncEvent>(BULK_SYNC_EVENT, { detail: event }));
}

function start(): void {
  mountList();
  startBulkSelection();
  startBulkActionBar();
}

function finishThread(
  threadId: string,
  index: number,
  total: number,
  outcome: BulkThreadOutcome,
): void {
  dispatchBulkSession({ type: 'thread-finished', threadId, outcome });
  emit({ type: 'thread-finished', threadId, index, total, outcome });
}

describe('bulk action bar rendering', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  afterEach(() => {
    stopBulkActionBar();
    stopBulkSelection();
    resetBulkSyncRuntime();
    resetDom(LIST_URL);
  });

  it('appears only when conversations are selected and shows count and scope', () => {
    start();

    expect(bar().hidden).toBe(true);

    click(checkboxFor('2-one'));
    expect(bar().hidden).toBe(false);
    expect(query('[data-jarvis-bulk-action-bar] .jarvis-bulk-action-bar__count').textContent).toBe(
      '1 selected',
    );

    const scope = query<HTMLSelectElement>('[data-jarvis-bulk-scope]');
    expect(scope.value).toBe('since-last-sync');
    expect(Array.from(scope.options).map((option) => option.textContent)).toEqual([
      'Since last sync',
      'Last day',
      'Last week',
      'Entire thread',
    ]);
    expect(query<HTMLButtonElement>('[data-jarvis-bulk-sync]').textContent).toBe('Sync Selected');
    expect(query<HTMLButtonElement>('[data-jarvis-bulk-sync]').disabled).toBe(false);
    expect(
      query<HTMLElement>('.jarvis-bulk-action-bar__results').hidden,
    ).toBe(true);

    click(query('[data-jarvis-bulk-deselect]'));
    expect(getSelectedThreadIds()).toEqual([]);
    expect(bar().hidden).toBe(true);
  });

  it('updates the selected count for select all and clear', () => {
    start();
    click(checkboxFor('2-one'));
    expect(query('.jarvis-bulk-action-bar__count').textContent).toBe('1 selected');

    click(query('[data-jarvis-bulk-select-all]'));
    expect(query('.jarvis-bulk-action-bar__count').textContent).toBe('3 selected');
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-two', '2-three']);

    click(query('[data-jarvis-bulk-deselect]'));
    expect(query('.jarvis-bulk-action-bar__count').textContent).toBe('0 selected');
    expect(bar().hidden).toBe(true);
  });

  it('keeps a chosen time range in the selector', () => {
    start();
    click(checkboxFor('2-one'));

    const scope = query<HTMLSelectElement>('[data-jarvis-bulk-scope]');
    scope.value = 'last-week';
    scope.dispatchEvent(new Event('change', { bubbles: true }));

    expect(scope.value).toBe('last-week');
    expect(Array.from(scope.options).map((option) => option.value)).toEqual([
      'since-last-sync',
      'last-day',
      'last-week',
      'entire-thread',
    ]);

    // A later selection change re-renders the bar; the chosen range sticks.
    click(checkboxFor('2-two'));
    expect(query<HTMLSelectElement>('[data-jarvis-bulk-scope]').value).toBe('last-week');
  });
});

describe('bulk action bar progress', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  afterEach(() => {
    stopBulkActionBar();
    stopBulkSelection();
    resetBulkSyncRuntime();
    resetDom(LIST_URL);
  });

  it('shows X / N, the current contact, and Cancel during a run', () => {
    start();
    click(checkboxFor('2-one'));
    click(checkboxFor('2-two'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two'] });
    emit({
      type: 'batch-started',
      threadIds: ['2-one', '2-two'],
      scope: 'since-last-sync',
    });
    dispatchBulkSession({ type: 'thread-started', threadId: '2-one' });
    emit({
      type: 'thread-started',
      threadId: '2-one',
      index: 0,
      total: 2,
      contactName: 'Ada Lovelace',
    });

    const progress = query<HTMLElement>('[data-jarvis-bulk-progress]');
    expect(query<HTMLElement>('[data-jarvis-bulk-progress-label]').textContent).toBe('0 / 2');
    expect(progress.getAttribute('aria-valuemax')).toBe('2');
    expect(progress.getAttribute('aria-valuenow')).toBe('0');
    expect(query('[data-jarvis-bulk-current]').textContent).toContain('Ada Lovelace');
    expect(query<HTMLButtonElement>('[data-jarvis-bulk-cancel]').disabled).toBe(false);
    expect(
      query<HTMLElement>('[data-jarvis-bulk-progress]').closest<HTMLElement>(
        '.jarvis-bulk-action-bar__progress-row',
      )?.hidden,
    ).toBe(false);

    finishThread('2-one', 0, 2, {
      status: 'synced',
      messageCount: 2,
      watermarkAdvanced: true,
    });

    expect(query('[data-jarvis-bulk-progress-label]').textContent).toBe('1 / 2');
    expect(query('[data-jarvis-bulk-progress]').getAttribute('aria-valuenow')).toBe('1');
    expect(query('[data-jarvis-bulk-results-toggle]').textContent).toContain('Show results (2)');

    click(query('[data-jarvis-bulk-results-toggle]'));
    const items = Array.from(
      document.querySelectorAll<HTMLElement>('[data-jarvis-bulk-results] .jarvis-bulk-action-bar__result'),
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain('Ada Lovelace');
    expect(items[0]?.textContent).toContain('Synced · 2 messages');
    expect(items[1]?.textContent).toContain('Waiting');
  });

  it('disables Cancel and announces cancellation after the request', () => {
    start();
    click(checkboxFor('2-one'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    emit({ type: 'batch-started', threadIds: ['2-one'], scope: 'since-last-sync' });
    dispatchBulkSession({ type: 'thread-started', threadId: '2-one' });
    emit({ type: 'thread-started', threadId: '2-one', index: 0, total: 1, contactName: 'Ada' });

    const cancel = query<HTMLButtonElement>('[data-jarvis-bulk-cancel]');
    click(cancel);

    expect(cancel.disabled).toBe(true);
    expect(cancel.textContent).toBe('Cancelling…');
    expect(query('[data-jarvis-bulk-live]').textContent).toContain('Cancelling');
  });
});

describe('bulk action bar summary and retry', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  afterEach(() => {
    stopBulkActionBar();
    stopBulkSelection();
    resetBulkSyncRuntime();
    resetDom(LIST_URL);
  });

  it('shows succeeded/skipped/failed, expands results, and keeps failed threads selected', async () => {
    start();
    click(query('[data-jarvis-bulk-select-all]'));
    expect(getSelectedThreadIds()).toEqual(['2-one', '2-two', '2-three']);

    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two', '2-three'] });
    emit({
      type: 'batch-started',
      threadIds: ['2-one', '2-two', '2-three'],
      scope: 'since-last-sync',
    });
    finishThread('2-one', 0, 3, {
      status: 'synced',
      messageCount: 4,
      watermarkAdvanced: true,
    });
    finishThread('2-two', 1, 3, { status: 'skipped', reason: 'group-thread' });
    finishThread('2-three', 2, 3, {
      status: 'failed',
      error: { code: 'SEND_FAILED', message: 'Mailbox unavailable.', retryable: true },
    });

    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });
    await flushMicrotasks();

    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 1 succeeded, 1 skipped, 1 failed.',
    );
    expect(query('[data-jarvis-bulk-live]').textContent).toContain(
      'Bulk sync complete: 1 succeeded, 1 skipped, 1 failed.',
    );

    const retry = query<HTMLButtonElement>('[data-jarvis-bulk-retry]');
    expect(retry.hidden).toBe(false);
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe('Retry Failed (1)');

    // Successful and skipped threads are cleared; the failed thread stays.
    expect(getSelectedThreadIds()).toEqual(['2-three']);
    expect(checkboxFor('2-one').checked).toBe(false);
    expect(checkboxFor('2-two').checked).toBe(false);
    expect(checkboxFor('2-three').checked).toBe(true);

    const results = query<HTMLElement>('[data-jarvis-bulk-results]');
    expect(results.hidden).toBe(false);
    const statuses = Array.from(results.querySelectorAll('.jarvis-bulk-action-bar__result-status'));
    expect(statuses.map((status) => status.textContent)).toEqual([
      'Synced · 4 messages',
      'Skipped: group thread',
      'Failed: Mailbox unavailable.',
    ]);
  });

  it('hides Retry failed when the run had no failures', () => {
    start();
    click(checkboxFor('2-one'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    emit({ type: 'batch-started', threadIds: ['2-one'], scope: 'since-last-sync' });
    finishThread('2-one', 0, 1, {
      status: 'skipped',
      reason: 'no-new-messages',
    });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 0 succeeded, 1 skipped, 0 failed.',
    );
    expect(query<HTMLButtonElement>('[data-jarvis-bulk-retry]').hidden).toBe(true);
  });

  it('marks a synced thread with capped history as partial', () => {
    start();
    click(checkboxFor('2-one'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    emit({ type: 'batch-started', threadIds: ['2-one'], scope: 'entire-thread' });
    finishThread('2-one', 0, 1, {
      status: 'synced',
      messageCount: 3,
      watermarkAdvanced: false,
      historyTruncated: true,
      truncationReason: 'cap',
    });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    const rows = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-jarvis-bulk-results] .jarvis-bulk-action-bar__result',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute('data-truncated')).toBe('true');
    expect(
      rows[0]?.querySelector('.jarvis-bulk-action-bar__result-status')?.textContent,
    ).toBe('Synced · 3 messages · partial history (cap)');
    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 1 succeeded, 0 skipped, 0 failed, 1 partial history.',
    );
  });

  it('marks a skipped no-new-messages thread with timed-out history as partial', () => {
    start();
    click(checkboxFor('2-one'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    emit({ type: 'batch-started', threadIds: ['2-one'], scope: 'last-week' });
    finishThread('2-one', 0, 1, {
      status: 'skipped',
      reason: 'no-new-messages',
      historyTruncated: true,
      truncationReason: 'timeout',
    });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    const row = query<HTMLElement>('[data-jarvis-bulk-results] .jarvis-bulk-action-bar__result');
    expect(row.getAttribute('data-truncated')).toBe('true');
    expect(row.querySelector('.jarvis-bulk-action-bar__result-status')?.textContent).toBe(
      'Skipped: no new messages · partial history (timeout)',
    );
    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 0 succeeded, 1 skipped, 0 failed, 1 partial history.',
    );
  });

  it('counts only truncated threads in the partial-history summary', () => {
    start();
    click(query('[data-jarvis-bulk-select-all]'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two', '2-three'] });
    emit({
      type: 'batch-started',
      threadIds: ['2-one', '2-two', '2-three'],
      scope: 'since-last-sync',
    });
    finishThread('2-one', 0, 3, {
      status: 'synced',
      messageCount: 2,
      watermarkAdvanced: false,
      historyTruncated: true,
      truncationReason: 'scope',
    });
    finishThread('2-two', 1, 3, {
      status: 'synced',
      messageCount: 5,
      watermarkAdvanced: true,
    });
    finishThread('2-three', 2, 3, { status: 'skipped', reason: 'group-thread' });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 2 succeeded, 1 skipped, 0 failed, 1 partial history.',
    );
  });

  it('leaves normal outcomes and summaries unchanged', () => {
    start();
    click(checkboxFor('2-one'));
    click(checkboxFor('2-two'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one', '2-two'] });
    emit({ type: 'batch-started', threadIds: ['2-one', '2-two'], scope: 'since-last-sync' });
    finishThread('2-one', 0, 2, {
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: true,
    });
    finishThread('2-two', 1, 2, { status: 'skipped', reason: 'no-new-messages' });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    const rows = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-jarvis-bulk-results] .jarvis-bulk-action-bar__result',
      ),
    );
    expect(
      rows.map(
        (row) => row.querySelector('.jarvis-bulk-action-bar__result-status')?.textContent,
      ),
    ).toEqual(['Synced · 1 message', 'Skipped: no new messages']);
    expect(rows.map((row) => row.getAttribute('data-truncated'))).toEqual([null, null]);
    expect(query('[data-jarvis-bulk-summary]').textContent).toBe(
      'Bulk sync complete: 1 succeeded, 1 skipped, 0 failed.',
    );
  });

  it('hides the bar outside messaging and keeps the summary on messaging routes', () => {
    start();
    click(checkboxFor('2-one'));

    dispatchBulkSession({ type: 'start', threadIds: ['2-one'] });
    emit({ type: 'batch-started', threadIds: ['2-one'], scope: 'since-last-sync' });
    finishThread('2-one', 0, 1, {
      status: 'synced',
      messageCount: 1,
      watermarkAdvanced: true,
    });
    dispatchBulkSession({ type: 'complete' });
    emit({ type: 'batch-completed', cancelled: false, snapshot: getBulkSyncStateSnapshot() });

    setDocumentUrl(THREAD_URL);
    syncBulkActionBarRoute();
    expect(bar().hidden).toBe(false);

    setDocumentUrl('https://www.linkedin.com/feed/');
    syncBulkActionBarRoute();
    expect(bar().hidden).toBe(true);
  });
});
