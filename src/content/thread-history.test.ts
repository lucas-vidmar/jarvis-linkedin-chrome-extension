// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  extractThreadHistory,
  mergeHistoryMessages,
  scopeLoadsOlderHistory,
} from '@/content/thread-history';
import {
  CONTACT_URL,
  renderThreadWithGroups,
  resetDom,
  type DayGroupFixture,
} from '@/content/test-fixtures/linkedin-dom';
import type { ComposerMessage } from '@/shared/composer';

const NOW = new Date('2026-08-14T12:00:00Z');
const CONTACT = { contactName: 'Ada Lovelace', contactUrl: CONTACT_URL };

interface HistoryMessage {
  text: string;
  datetime: string;
  sender?: 'self' | 'contact';
}

function rowHtml(message: HistoryMessage): string {
  const other =
    (message.sender ?? 'contact') === 'contact' ? ' msg-s-event-listitem--other' : '';
  return `<div class="msg-s-event-listitem${other}">
    <p class="msg-s-event-listitem__body">${message.text}</p>
    <time class="msg-s-message-group__timestamp" datetime="${message.datetime}">10:00 AM</time>
  </div>`;
}

function groupHtml(messages: HistoryMessage[]): string {
  return `<div class="msg-s-message-list__event">${messages.map(rowHtml).join('')}</div>`;
}

function rect(top: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    left: 0,
    right: 0,
    bottom: top,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

interface SimulatedThread {
  root: HTMLElement;
  list: HTMLElement;
  loadedBatches: () => number;
}

/**
 * Renders a scrollable thread whose "scroll to top" handler prepends the next
 * older batch. The final batch also moves the first group flush with the top,
 * which is how a fully loaded list stops looking truncated.
 */
function mountSimulatedThread(
  initial: HistoryMessage[],
  olderBatches: HistoryMessage[][],
): SimulatedThread {
  const groups: DayGroupFixture[] = [
    {
      rows: initial.map((message) => ({
        text: message.text,
        datetime: message.datetime,
        sender: message.sender ?? 'contact',
      })),
    },
  ];
  document.body.innerHTML = renderThreadWithGroups(groups);
  const root = document.querySelector<HTMLElement>('.msg-thread')!;
  const list = document.querySelector<HTMLElement>('.msg-s-message-list')!;
  list.style.overflowY = 'auto';

  let loaded = 0;
  let scrollTop = 0;
  Object.defineProperty(list, 'clientHeight', { value: 400, configurable: true });
  Object.defineProperty(list, 'scrollHeight', {
    configurable: true,
    get: () => 1000 + loaded * 600,
  });
  Object.defineProperty(list, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });

  function firstGroup(): HTMLElement | null {
    return list.querySelector<HTMLElement>('.msg-s-message-list__event');
  }

  function placeFirstGroup(): void {
    const group = firstGroup();
    if (!group) return;
    // Still more above while older batches remain; flush once all are loaded.
    const top = loaded >= olderBatches.length ? 0 : 40;
    group.getBoundingClientRect = () => rect(top);
  }

  placeFirstGroup();

  list.addEventListener('scroll', () => {
    if (loaded >= olderBatches.length) {
      placeFirstGroup();
      return;
    }
    const batch = olderBatches[loaded]!;
    const wrapper = document.createElement('div');
    wrapper.className = 'msg-s-message-list__event';
    wrapper.innerHTML = batch.map(rowHtml).join('');
    list.prepend(wrapper);
    loaded += 1;
    placeFirstGroup();
  });

  return { root, list, loadedBatches: () => loaded };
}

function noop(): void {
  // Intentionally does not scroll, simulating a list that never loads more.
}

describe('extractThreadHistory', () => {
  beforeEach(() => {
    resetDom();
  });

  it('loads older windows, deduplicates by fingerprint and returns chronological order', async () => {
    const thread = mountSimulatedThread(
      [
        { text: 'newer', datetime: '2026-08-13T10:00:00Z' },
        { text: 'newest', datetime: '2026-08-14T10:00:00Z' },
      ],
      [
        [
          { text: 'older', datetime: '2026-08-12T10:00:00Z' },
          // Same sender/time/text as an already loaded row: must dedupe.
          { text: 'newest', datetime: '2026-08-14T10:00:00Z' },
        ],
        [{ text: 'oldest', datetime: '2026-08-11T10:00:00Z' }],
      ],
    );

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'entire-thread',
      scrollContainer: thread.list,
      now: () => 0,
      sleep: async () => undefined,
      maxRounds: 10,
    });

    expect(result.truncated).toBe(false);
    expect(result.cancelled).toBe(false);
    expect(result.reason).toBeUndefined();
    expect(result.rounds).toBeGreaterThanOrEqual(2);
    expect(thread.loadedBatches()).toBe(2);
    expect(result.messages.map((message) => message.text)).toEqual([
      'oldest',
      'older',
      'newer',
      'newest',
    ]);
    expect(new Set(result.messages.map((message) => message.fingerprint)).size).toBe(4);
  });

  it('uses the loaded window with an explicit status when the scope does not need older history', async () => {
    const thread = mountSimulatedThread(
      [{ text: 'only', datetime: '2026-08-14T10:00:00Z' }],
      [[{ text: 'older', datetime: '2026-08-12T10:00:00Z' }]],
    );

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'last-day',
      scrollContainer: thread.list,
    });

    expect(result.messages.map((message) => message.text)).toEqual(['only']);
    expect(result.truncated).toBe(true);
    expect(result.reason).toBe('scope');
    expect(result.rounds).toBe(0);
    expect(thread.loadedBatches()).toBe(0);
  });

  it('stops at the last-week boundary without reporting truncation', async () => {
    const thread = mountSimulatedThread(
      [{ text: 'this week', datetime: '2026-08-14T10:00:00Z' }],
      [
        [
          { text: 'eight days ago', datetime: '2026-08-06T10:00:00Z' },
          { text: 'three days ago', datetime: '2026-08-11T10:00:00Z' },
        ],
        [{ text: 'ancient', datetime: '2026-07-01T10:00:00Z' }],
      ],
    );

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'last-week',
      scrollContainer: thread.list,
      now: () => 0,
      sleep: async () => undefined,
      maxRounds: 10,
    });

    expect(result.truncated).toBe(false);
    // One scroll is enough to reach a message older than seven days.
    expect(thread.loadedBatches()).toBe(1);
    expect(result.messages.map((message) => message.text)).toEqual([
      'eight days ago',
      'three days ago',
      'this week',
    ]);
  });

  it('reports a timeout and keeps the accumulated window when loading stalls', async () => {
    const thread = mountSimulatedThread(
      [{ text: 'only', datetime: '2026-08-14T10:00:00Z' }],
      [[{ text: 'older', datetime: '2026-08-12T10:00:00Z' }]],
    );
    let clock = 0;

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'entire-thread',
      scrollContainer: thread.list,
      scrollToTop: noop,
      now: () => clock,
      sleep: async (timeoutMs) => {
        clock += timeoutMs;
      },
      timeoutMs: 300,
      roundTimeoutMs: 100,
      pollIntervalMs: 50,
      maxRounds: 10,
    });

    expect(result.truncated).toBe(true);
    expect(result.reason).toBe('timeout');
    expect(result.cancelled).toBe(false);
    expect(result.rounds).toBe(1);
    expect(result.messages.map((message) => message.text)).toEqual(['only']);
  });

  it('stops at the round cap and reports it', async () => {
    const thread = mountSimulatedThread(
      [{ text: 'initial', datetime: '2026-08-14T10:00:00Z' }],
      [
        [{ text: 'one', datetime: '2026-08-13T10:00:00Z' }],
        [{ text: 'two', datetime: '2026-08-12T10:00:00Z' }],
        [{ text: 'three', datetime: '2026-08-11T10:00:00Z' }],
      ],
    );

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'entire-thread',
      scrollContainer: thread.list,
      now: () => 0,
      sleep: async () => undefined,
      maxRounds: 2,
    });

    expect(result.truncated).toBe(true);
    expect(result.reason).toBe('cap');
    expect(result.rounds).toBe(2);
    expect(thread.loadedBatches()).toBe(2);
  });

  it('stops promptly when cancelled between scroll rounds', async () => {
    const thread = mountSimulatedThread(
      [{ text: 'initial', datetime: '2026-08-14T10:00:00Z' }],
      [[{ text: 'older', datetime: '2026-08-12T10:00:00Z' }]],
    );
    let cancelled = false;

    const result = await extractThreadHistory(thread.root, CONTACT, NOW, {
      scope: 'entire-thread',
      scrollContainer: thread.list,
      scrollToTop: () => {
        cancelled = true;
      },
      isCancelled: () => cancelled,
      now: () => 0,
      sleep: async () => undefined,
      maxRounds: 10,
    });

    expect(result.cancelled).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.reason).toBe('cancelled');
  });

  it('only scrolls for entire-thread and last-week', () => {
    expect(scopeLoadsOlderHistory('entire-thread')).toBe(true);
    expect(scopeLoadsOlderHistory('last-week')).toBe(true);
    expect(scopeLoadsOlderHistory('last-day')).toBe(false);
    expect(scopeLoadsOlderHistory('since-last-sync')).toBe(false);
    expect(scopeLoadsOlderHistory('selected')).toBe(false);
  });
});

describe('mergeHistoryMessages', () => {
  function message(text: string, timestampMs: number): ComposerMessage {
    return {
      senderKey: 'contact',
      timestampMs,
      text,
      fingerprint: `${text}-${timestampMs}`.padEnd(64, '0'),
    };
  }

  it('prepends an older window and ignores repeated fingerprints', () => {
    const merged = mergeHistoryMessages(
      [message('b', 2), message('c', 3)],
      [message('a', 1), message('b', 2), message('c', 3)],
    );

    expect(merged.map((entry) => entry.text)).toEqual(['a', 'b', 'c']);
  });

  it('sorts the union when a virtualized list shares no fingerprints', () => {
    const merged = mergeHistoryMessages(
      [message('c', 3), message('d', 4)],
      [message('a', 1), message('b', 2)],
    );

    expect(merged.map((entry) => entry.text)).toEqual(['a', 'b', 'c', 'd']);
  });
});
