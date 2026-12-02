// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ThreadIdentityMismatchError,
  ThreadLoadTimeoutError,
  captureThreadIdentity,
  findThreadRow,
  inspectThread,
  navigateToThreadUrl,
  openConversationThread,
  threadUrl,
  waitForThreadReady,
} from '@/content/thread-navigation';
import {
  renderConversationList,
  renderThreadWithGroups,
  resetDom,
  setDocumentUrl,
} from '@/content/test-fixtures/linkedin-dom';

const LIST_URL = 'https://www.linkedin.com/messaging/';
const THREAD_ONE_URL = 'https://www.linkedin.com/messaging/thread/2-one/';
const THREAD_TWO_URL = 'https://www.linkedin.com/messaging/thread/2-two/';

function mountList(): void {
  document.body.innerHTML = renderConversationList([
    { threadId: '2-one', contactName: 'Ada Lovelace' },
    { threadId: '2-two', contactName: 'Grace Hopper' },
  ]);
}

function mountThread(
  contactName = 'Ada Lovelace',
  contactHref = 'https://www.linkedin.com/in/ada-lovelace',
): void {
  document.body.innerHTML = renderThreadWithGroups(
    [
      {
        header: 'Today',
        rows: [
          {
            text: 'hello',
            sender: 'contact',
            time: '10:00 AM',
            datetime: '2026-08-14T10:00:00Z',
          },
        ],
      },
    ],
    { contactName, contactHref },
  );
}

beforeEach(() => {
  resetDom(LIST_URL);
});

afterEach(() => {
  vi.useRealTimers();
  resetDom(LIST_URL);
});

describe('thread opening', () => {
  it('clicks the rendered sidebar row when it is available', () => {
    mountList();
    const click = vi.fn();

    const method = openConversationThread('2-two', { doc: document, click });

    expect(method).toBe('row');
    expect(click).toHaveBeenCalledTimes(1);
    expect((click.mock.calls[0]![0] as HTMLAnchorElement).href).toContain(
      '/messaging/thread/2-two/',
    );
    expect(findThreadRow('2-two')?.threadId).toBe('2-two');
  });

  it('uses the SPA fallback when the row is virtualized off-screen', () => {
    mountList();
    const navigate = vi.fn();

    const method = openConversationThread('2-missing', { doc: document, navigate });

    expect(method).toBe('url');
    expect(navigate).toHaveBeenCalledWith('2-missing');
    expect(captureThreadIdentity('2-missing')).toBeNull();
  });

  it('navigates with pushState and a synthetic popstate', () => {
    const pushState = vi.fn();
    const dispatchPopState = vi.fn();

    navigateToThreadUrl('2-two', { pushState, dispatchPopState });

    expect(pushState).toHaveBeenCalledWith(threadUrl('2-two'));
    expect(dispatchPopState).toHaveBeenCalledTimes(1);
    expect(threadUrl('2-two')).toBe(THREAD_TWO_URL);
  });
});

describe('thread readiness', () => {
  it('waits for the URL, thread root, roster, message list and rows', async () => {
    vi.useFakeTimers();
    mountList();

    const promise = waitForThreadReady('2-one', { timeoutMs: 1_000, pollIntervalMs: 100 });
    expect(inspectThread('2-one').ready).toBe(false);

    mountThread();
    setDocumentUrl(THREAD_ONE_URL);
    await vi.advanceTimersByTimeAsync(100);

    const context = await promise;
    expect(context.group).toBe(false);
    expect(context.contact?.contactName).toBe('Ada Lovelace');
    expect(context.contact?.contactUrl).toBe('https://www.linkedin.com/in/ada-lovelace');
  });

  it('does not accept a rendered thread until the target URL matches', async () => {
    vi.useFakeTimers();
    mountThread();
    setDocumentUrl(THREAD_TWO_URL);

    const promise = waitForThreadReady('2-one', { timeoutMs: 300, pollIntervalMs: 100 });
    const assertion = expect(promise).rejects.toBeInstanceOf(ThreadLoadTimeoutError);
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('times out instead of waiting forever for a missing thread', async () => {
    vi.useFakeTimers();

    const promise = waitForThreadReady('2-never', { timeoutMs: 300, pollIntervalMs: 100 });
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ThreadLoadTimeoutError',
      code: 'THREAD_LOAD_TIMEOUT',
      threadId: '2-never',
    });
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('waits for the loading sentinel to clear before reporting ready', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = renderThreadWithGroups(
      [
        {
          header: 'Today',
          sentinelBefore: '<div aria-busy="true">Loading older messages…</div>',
          rows: [
            {
              text: 'hello',
              sender: 'contact',
              time: '10:00 AM',
              datetime: '2026-08-14T10:00:00Z',
            },
          ],
        },
      ],
    );
    setDocumentUrl(THREAD_ONE_URL);

    let resolved = false;
    const promise = waitForThreadReady('2-one', {
      timeoutMs: 1_000,
      pollIntervalMs: 100,
    }).then((context) => {
      resolved = true;
      return context;
    });

    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false);
    expect(inspectThread('2-one').loading).toBe(true);

    document.querySelector('[aria-busy="true"]')?.remove();
    await vi.advanceTimersByTimeAsync(100);

    const context = await promise;
    expect(resolved).toBe(true);
    expect(context.contact?.contactUrl).toBe('https://www.linkedin.com/in/ada-lovelace');
  });

  it('keeps waiting when the URL matches but the roster still shows the previous thread', async () => {
    vi.useFakeTimers();
    mountList();
    const identity = captureThreadIdentity('2-two');
    expect(identity).toEqual({
      contactName: 'grace hopper',
      contactUrl: null,
    });

    // SPA race: URL already points at thread B while the DOM still shows A.
    mountThread('Ada Lovelace', 'https://www.linkedin.com/in/ada-lovelace');
    setDocumentUrl(THREAD_TWO_URL);

    let resolved = false;
    const promise = waitForThreadReady('2-two', {
      expectedIdentity: identity,
      timeoutMs: 1_000,
      pollIntervalMs: 100,
    }).then((context) => {
      resolved = true;
      return context;
    });

    await vi.advanceTimersByTimeAsync(300);
    expect(resolved).toBe(false);

    // Only once the roster actually changes to B may the wait resolve.
    mountThread('Grace Hopper', 'https://www.linkedin.com/in/grace-hopper');
    await vi.advanceTimersByTimeAsync(100);

    const context = await promise;
    expect(context.contact?.contactName).toBe('Grace Hopper');
    expect(context.contact?.contactUrl).toBe('https://www.linkedin.com/in/grace-hopper');
  });

  it('captures the row profile URL and requires it when present', async () => {
    vi.useFakeTimers();
    mountList();
    const row = findThreadRow('2-two');
    if (!row) throw new Error('missing fixture row');
    row.row.insertAdjacentHTML(
      'beforeend',
      '<a href="https://www.linkedin.com/in/grace-hopper/">profile</a>',
    );

    const identity = captureThreadIdentity('2-two');
    expect(identity).toEqual({
      contactName: 'grace hopper',
      contactUrl: 'https://www.linkedin.com/in/grace-hopper',
    });

    mountThread('Grace Hopper', 'https://www.linkedin.com/in/ada-lovelace');
    setDocumentUrl(THREAD_TWO_URL);

    const promise = waitForThreadReady('2-two', {
      expectedIdentity: identity,
      timeoutMs: 300,
      pollIntervalMs: 100,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(ThreadIdentityMismatchError);
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('reports THREAD_IDENTITY_MISMATCH when the roster never changes', async () => {
    vi.useFakeTimers();
    mountList();
    const identity = captureThreadIdentity('2-two');
    mountThread('Ada Lovelace', 'https://www.linkedin.com/in/ada-lovelace');
    setDocumentUrl(THREAD_TWO_URL);

    const promise = waitForThreadReady('2-two', {
      expectedIdentity: identity,
      timeoutMs: 300,
      pollIntervalMs: 100,
    });
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ThreadIdentityMismatchError',
      code: 'THREAD_IDENTITY_MISMATCH',
      threadId: '2-two',
    });
    await vi.advanceTimersByTimeAsync(400);
    await assertion;
  });

  it('falls back to URL/DOM readiness when the row has no identity signals', async () => {
    vi.useFakeTimers();
    mountThread();
    setDocumentUrl(THREAD_ONE_URL);

    const promise = waitForThreadReady('2-one', {
      expectedIdentity: { contactName: null, contactUrl: null },
      timeoutMs: 300,
      pollIntervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);

    const context = await promise;
    expect(context.contact?.contactName).toBe('Ada Lovelace');
  });

  it('recognizes a group thread as ready and returns no contact', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = renderThreadWithGroups(
      [
        {
          header: 'Today',
          rows: [
            {
              text: 'hello everyone',
              sender: 'contact',
              time: '10:00 AM',
              datetime: '2026-08-14T10:00:00Z',
            },
          ],
        },
      ],
      {
        rosterHtml: `<div class="msg-title-bar">
          <a class="msg-thread__link-to-profile" href="https://www.linkedin.com/in/ada-lovelace">
            <img alt="Ada Lovelace" src="avatar.png">
            <h2 class="msg-entity-lockup__entity-title">You, Ada Lovelace and Grace Hopper</h2>
          </a>
        </div>`,
      },
    );
    setDocumentUrl(THREAD_ONE_URL);

    const promise = waitForThreadReady('2-one', { timeoutMs: 1_000, pollIntervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);

    const context = await promise;
    expect(context.group).toBe(true);
    expect(context.contact).toBeNull();
  });
});
