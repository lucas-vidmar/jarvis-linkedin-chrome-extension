// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  findConversationListRows,
  findConversationRowMount,
  findConversationRows,
  getConversationRowAvatarCount,
  getConversationRowTitle,
  isGroupConversationRow,
  readConversationRow,
} from '@/content/conversation-list';
import {
  CONTACT_NAME,
  renderConversationList,
  resetDom,
} from '@/content/test-fixtures/linkedin-dom';

const LIST_URL = 'https://www.linkedin.com/messaging/';
const THREAD_ONE = 'https://www.linkedin.com/messaging/thread/2-one/';
const THREAD_TWO = 'https://www.linkedin.com/messaging/thread/2-two/';

function mount(html: string): void {
  document.body.innerHTML = html;
}

describe('conversation list discovery', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  it('finds visible rows in DOM order and extracts their thread ids', () => {
    mount(
      renderConversationList([
        { threadId: '2-one', contactName: 'Ada Lovelace' },
        { threadId: '2-two', contactName: 'Grace Hopper' },
      ]),
    );

    const rows = findConversationRows(document);
    expect(rows).toHaveLength(2);
    expect(findConversationListRows(document)).toEqual([
      expect.objectContaining({ threadId: '2-one' }),
      expect.objectContaining({ threadId: '2-two' }),
    ]);
    expect(rows.map((row) => readConversationRow(row)?.threadId)).toEqual(['2-one', '2-two']);
  });

  it('ignores hidden rows, reserved routes, and non-thread links', () => {
    mount(`${renderConversationList([
      { threadId: '2-one', contactName: 'Ada Lovelace' },
      { threadId: '2-hidden', contactName: 'Grace Hopper', hidden: true },
      { threadId: 'new', contactName: 'A Group' },
    ])}<ul class="msg-conversations-container__conversations-list">
      <li class="msg-conversation-listitem"><a href="https://www.linkedin.com/in/ada-lovelace">Ada</a></li>
      <li class="msg-conversation-listitem"><a href="https://www.linkedin.com/messaging/thread/">No id</a></li>
    </ul>`);

    expect(findConversationListRows(document).map((item) => item.threadId)).toEqual(['2-one']);
  });

  it('falls back to link-derived discovery when LinkedIn changes row classes', () => {
    mount(
      renderConversationList([
        { threadId: '2-one', contactName: 'Ada Lovelace', omitRowClass: true, omitLinkClass: true },
        { threadId: '2-two', contactName: 'Grace Hopper', omitRowClass: true, omitLinkClass: true },
      ]),
    );

    const rows = findConversationRows(document);
    expect(rows).toHaveLength(2);
    expect(findConversationListRows(document).map((item) => item.threadId)).toEqual([
      '2-one',
      '2-two',
    ]);
  });

  it('resolves relative thread hrefs against the page URL', () => {
    mount(
      renderConversationList([
        { threadId: '2-relative', href: '/messaging/thread/2-relative/' },
      ]),
    );

    expect(readConversationRow(findConversationRows(document)[0]!)?.threadId).toBe('2-relative');
  });

  it('dedupes rows and refuses a row whose links point at different threads', () => {
    mount(`<div class="msg-conversations-container__conversations-list">
      <li class="msg-conversation-listitem">
        <a href="${THREAD_ONE}">Ada Lovelace</a>
        <a href="${THREAD_ONE}">Ada Lovelace preview</a>
      </li>
      <li class="msg-conversation-listitem">
        <a href="${THREAD_TWO}">One</a>
        <a href="https://www.linkedin.com/messaging/thread/2-three/">Two</a>
      </li>
    </div>`);

    const rows = findConversationRows(document);
    expect(rows).toHaveLength(2);
    expect(readConversationRow(rows[0]!)?.threadId).toBe('2-one');
    expect(readConversationRow(rows[1]!)).toBeNull();
    expect(findConversationListRows(document)).toHaveLength(1);
  });

  it('treats an anchor row as its own row and mount point', () => {
    mount(
      `<div class="msg-conversations-container__conversations-list"><a class="msg-conversation-listitem__link" href="${THREAD_ONE}">Ada Lovelace</a></div>`,
    );

    const row = document.querySelector<HTMLAnchorElement>('a.msg-conversation-listitem__link')!;
    expect(readConversationRow(row)?.threadId).toBe('2-one');
    expect(findConversationRowMount(row)).toBe(row);
  });
});

describe('conversation row label and group signals', () => {
  beforeEach(() => {
    resetDom(LIST_URL);
  });

  function firstRow(fixture: Parameters<typeof renderConversationList>[0][number]): HTMLElement {
    mount(renderConversationList([fixture]));
    return findConversationRows(document)[0]!;
  }

  it('reads the row title and falls back to the avatar alt', () => {
    expect(getConversationRowTitle(firstRow({ threadId: '2-one' }))).toBe(CONTACT_NAME);
    expect(getConversationRowTitle(firstRow({ threadId: '2-one', title: '' }))).toBe(
      CONTACT_NAME,
    );
  });

  it('returns the link as the checkbox mount point', () => {
    const row = firstRow({ threadId: '2-one' });
    expect(findConversationRowMount(row)).toBe(
      row.querySelector('.msg-conversation-listitem__link'),
    );
  });

  it('keeps one-to-one names with credential commas out of the group bucket', () => {
    const row = firstRow({ threadId: '2-one', contactName: 'Ryan McPherson, CFA, FRM' });
    expect(isGroupConversationRow(row)).toBe(false);
  });

  it('marks participant-list titles, +N text, multiple avatars, and facepiles as groups', () => {
    expect(
      isGroupConversationRow(
        firstRow({ threadId: '2-one', title: 'Ada Lovelace, Grace Hopper' }),
      ),
    ).toBe(true);
    expect(
      isGroupConversationRow(firstRow({ threadId: '2-two', title: 'Ada Lovelace +2' })),
    ).toBe(true);
    expect(
      isGroupConversationRow(
        firstRow({ threadId: '2-three', extraAvatars: ['Grace Hopper'] }),
      ),
    ).toBe(true);
    expect(
      isGroupConversationRow(
        firstRow({
          threadId: '2-four',
          extraHtml: '<div class="msg-facepile-grid"></div>',
        }),
      ),
    ).toBe(true);
  });

  it('counts each avatar once even when fallback selectors overlap', () => {
    const row = firstRow({ threadId: '2-one' });
    expect(getConversationRowAvatarCount(row)).toBe(1);
  });
});
