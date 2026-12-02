import {
  getThreadId,
  hasGroupTextIndicator,
  isVisible,
  looksLikeParticipantList,
} from '@/content/detect-conversation';
import { SELECTORS } from '@/content/selectors';

export interface ConversationListRow {
  row: HTMLElement;
  link: HTMLAnchorElement;
  threadId: string;
}

function collapseWhitespace(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function conversationListScopes(doc: Document): Array<Document | HTMLElement> {
  const containers: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  for (const selector of SELECTORS.conversationListContainers) {
    for (const container of doc.querySelectorAll<HTMLElement>(selector)) {
      if (seen.has(container)) continue;
      seen.add(container);
      containers.push(container);
    }
  }
  // Fall back to the whole document only when LinkedIn changes the container
  // markup. Row discovery still requires an exact thread href, so this cannot
  // turn an unrelated link into a conversation.
  return containers.length > 0 ? containers : [doc];
}

function findRowForLink(link: HTMLAnchorElement): HTMLElement | null {
  for (const selector of SELECTORS.conversationRows) {
    const row = link.closest<HTMLElement>(selector);
    if (row) return row;
  }
  return link.closest<HTMLElement>('li, [role="listitem"]') ?? link;
}

/**
 * Every visible conversation row in the messaging sidebar, in DOM order.
 * Discovery is driven by the row's thread href; the row class is only used to
 * widen a link into its containing list item. A row whose thread links disagree
 * is treated as ambiguous and skipped by `readConversationRow`.
 */
export function findConversationRows(doc: Document = document): HTMLElement[] {
  const rows: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  for (const scope of conversationListScopes(doc)) {
    for (const link of scope.querySelectorAll<HTMLAnchorElement>(
      SELECTORS.conversationThreadLinks,
    )) {
      if (!getThreadId(link.href)) continue;
      const row = findRowForLink(link);
      if (!row || seen.has(row)) continue;
      if (!isVisible(row)) continue;
      seen.add(row);
      rows.push(row);
    }
  }

  return rows;
}

/**
 * Parse a discovered row into the thread id the bulk queue will navigate to.
 * Returns null when the row has no valid thread link or its links disagree.
 */
export function readConversationRow(row: HTMLElement): ConversationListRow | null {
  const links = Array.from(
    row.querySelectorAll<HTMLAnchorElement>(SELECTORS.conversationThreadLinks),
  );
  if (row.matches(SELECTORS.conversationThreadLinks)) {
    links.unshift(row as HTMLAnchorElement);
  }

  const candidates = links
    .map((link) => ({ link, threadId: getThreadId(link.href) }))
    .filter((candidate): candidate is { link: HTMLAnchorElement; threadId: string } =>
      candidate.threadId !== null,
    );
  const first = candidates[0];
  if (!first) return null;
  if (candidates.some((candidate) => candidate.threadId !== first.threadId)) return null;

  return { row, link: first.link, threadId: first.threadId };
}

export function findConversationListRows(doc: Document = document): ConversationListRow[] {
  return findConversationRows(doc)
    .map((row) => readConversationRow(row))
    .filter((item): item is ConversationListRow => item !== null);
}

/**
 * Element that should host the bulk-selection checkbox overlay. LinkedIn's row
 * link is the stable, positioned surface; callers still attach their own
 * extension-owned listeners and markers.
 */
export function findConversationRowMount(row: HTMLElement): HTMLElement {
  for (const selector of SELECTORS.conversationRowMounts) {
    if (row.matches(selector)) return row;
    const mount = row.querySelector<HTMLElement>(selector);
    if (mount) return mount;
  }
  return row;
}

/** Visible name/title for a row, used for labels and "currently processing". */
export function getConversationRowTitle(row: HTMLElement): string {
  for (const selector of SELECTORS.conversationRowTitles) {
    const text = collapseWhitespace(row.querySelector<HTMLElement>(selector)?.textContent);
    if (text) return text;
  }

  for (const link of row.querySelectorAll<HTMLAnchorElement>(
    SELECTORS.conversationRowProfileLinks,
  )) {
    const text = collapseWhitespace(link.textContent);
    if (text) return text;
  }

  for (const avatar of row.querySelectorAll<HTMLImageElement>(
    SELECTORS.conversationRowAvatars.join(', '),
  )) {
    const alt = collapseWhitespace(avatar.getAttribute('alt'));
    if (alt) return alt;
  }

  return '';
}

export function getConversationRowAvatarCount(row: HTMLElement): number {
  const avatars = new Set<Element>();
  for (const selector of SELECTORS.conversationRowAvatars) {
    row.querySelectorAll(selector).forEach((avatar) => avatars.add(avatar));
  }
  return avatars.size;
}

/**
 * Reuses the thread-detection group heuristics (participant lists, "+N" text,
 * multiple avatars) plus LinkedIn's facepile markers. Group rows are excluded
 * from one-to-one bulk sync rather than attributed to an arbitrary contact.
 */
export function isGroupConversationRow(row: HTMLElement): boolean {
  const title = getConversationRowTitle(row);
  if (hasGroupTextIndicator(title)) return true;
  if (looksLikeParticipantList(title)) return true;

  for (const selector of SELECTORS.conversationRowGroupIndicators) {
    if (row.querySelector(selector)) return true;
  }

  return getConversationRowAvatarCount(row) > 1;
}
