import { SELECTORS } from '@/content/selectors';

const LINKEDIN_ORIGIN = 'https://www.linkedin.com';

const RESERVED_THREAD_SEGMENTS = new Set(['new', 'list', 'archive', 'index']);

export interface ContactRef {
  contactName: string;
  contactUrl: string;
}

export type ConversationDetection =
  | { kind: 'none' }
  | { kind: 'conversation'; contact: ContactRef };

interface ProfileReference {
  slug: string;
  url: string;
  element: Element;
}

interface RosterResult {
  refs: ProfileReference[];
  signature: string;
}

let selfSlug: string | null = null;
let mismatchState: { url: string; misses: number } | null = null;

/**
 * Extract the id from a `/messaging/thread/<id>/` URL, or null when the URL is
 * not a concrete thread. Reserved segments (`new`, `list`, ...) are routes, not
 * thread ids, so they are rejected here as well as by `isConversationThread`.
 */
export function getThreadId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length < 3) return null;
  if (segments[0] !== 'messaging' || segments[1] !== 'thread') return null;
  const threadId = segments[2];
  if (!threadId) return null;
  if (RESERVED_THREAD_SEGMENTS.has(threadId.toLowerCase())) return null;
  return threadId;
}

export function isConversationThread(url: string): boolean {
  return getThreadId(url) !== null;
}

export function isVisible(element: Element): boolean {
  if (element.getAttribute('aria-hidden') === 'true') return false;
  let node: Element | null = element;
  while (node) {
    const style = node instanceof HTMLElement ? getComputedStyle(node) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) {
      return false;
    }
    node = node.parentElement;
  }
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkOpacity: false });
  }
  return element.getClientRects().length > 0;
}

function findRosterCluster(root: HTMLElement): HTMLElement | null {
  for (const selector of SELECTORS.rosterClusters) {
    const cluster = root.querySelector<HTMLElement>(selector);
    if (cluster && isVisible(cluster)) return cluster;
  }
  return null;
}

export function findThreadRoot(doc: Document): HTMLElement | null {
  for (const selector of SELECTORS.threadRoots) {
    const root = doc.querySelector<HTMLElement>(selector);
    if (root && isVisible(root) && findRosterCluster(root)) return root;
  }
  return null;
}

function extractSlug(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value, LINKEDIN_ORIGIN);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^in\.linkedin\.com$/, 'www.linkedin.com');
  if (host !== 'www.linkedin.com' && host !== 'linkedin.com') {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const inIndex = parts.lastIndexOf('in');
  if (inIndex < 0 || inIndex >= parts.length - 1) return null;
  const slug = parts[inIndex + 1]?.replace(/[.\-]+$/g, '');
  return slug && slug.length > 0 ? slug : null;
}

function profileUrlFromSlug(slug: string): string {
  return `${LINKEDIN_ORIGIN}/in/${slug}`;
}

/**
 * Normalize any LinkedIn profile reference (absolute, relative or `in.`
 * hostname) to the canonical `https://www.linkedin.com/in/<slug>` URL used by
 * `ContactRef.contactUrl`. Returns null for non-profile URLs.
 */
export function normalizeProfileUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const slug = extractSlug(value);
  return slug ? profileUrlFromSlug(slug) : null;
}

function collapseWhitespace(value: string | null): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function getSelfSlug(doc: Document): string | null {
  if (selfSlug !== null) return selfSlug;
  const link = doc.querySelector<HTMLAnchorElement>(SELECTORS.selfSource);
  const href = link?.getAttribute('href');
  if (!href) {
    return null;
  }
  const slug = extractSlug(href);
  if (!slug) {
    return null;
  }
  selfSlug = slug;
  return selfSlug;
}

export function resetSelfSlugCache(): void {
  selfSlug = null;
}

function pushProfileReference(
  refs: ProfileReference[],
  seen: Set<string>,
  value: string | null | undefined,
  element: Element,
  selfSlugValue: string | null,
): void {
  if (!value) return;
  const slug = extractSlug(value);
  if (!slug) return;
  if (selfSlugValue && slug === selfSlugValue) return;
  const url = profileUrlFromSlug(slug);
  if (seen.has(url)) return;
  seen.add(url);
  refs.push({ slug, url, element });
}

/**
 * Group-name heuristic shared with conversation-list rows. A comma alone is not
 * enough (credentials such as "Ryan McPherson, CFA, FRM" are one person), so
 * require two multi-word segments or an explicit "You, ..." prefix.
 */
export function looksLikeParticipantList(nameText: string): boolean {
  // "You, Ada Lovelace" or "You and Ada Lovelace" is a group thread.
  if (/^You\s*(?:,|and\b)/i.test(nameText)) return true;

  const segments = nameText
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length < 2) return false;

  // A comma does not by itself mean several people: premium display names
  // append credentials ("Ryan McPherson, CFA, FRM"). Credentials are
  // single-token segments, so require two or more multi-word segments before
  // treating the text as a list of participants ("Ada Lovelace, Grace Hopper").
  return segments.filter((segment) => segment.split(/\s+/).length >= 2).length >= 2;
}

function participantNameText(cluster: HTMLElement): string {
  // The profile link also wraps the headline ("Vice President, AI Lead at
  // Morgan Stanley"). Its comma is not a participant separator, so prefer the
  // name heading and fall back to the link text only when no heading exists.
  const titles = Array.from(
    cluster.querySelectorAll<HTMLElement>(SELECTORS.participantNames.join(', ')),
  )
    .map((node) => collapseWhitespace(node.textContent))
    .filter(Boolean);
  if (titles.length > 0) return titles.join(' ');

  const nameNodes = cluster.querySelectorAll<HTMLElement>(SELECTORS.participantLinks);
  return Array.from(nameNodes)
    .map((node) => collapseWhitespace(stripSubtitleText(node)))
    .filter(Boolean)
    .join(' ');
}

function stripSubtitleText(node: HTMLElement): string {
  const copy = node.cloneNode(true) as HTMLElement;
  for (const selector of SELECTORS.threadSubtitles) {
    copy.querySelectorAll(selector).forEach((subtitle) => subtitle.remove());
  }
  return copy.textContent ?? '';
}

/** "+2" and "3 others" markers, shared with conversation-list row detection. */
export function hasGroupTextIndicator(text: string): boolean {
  return /\+[ ]?\d|\b\d+[ ]+(more|others?)\b/i.test(text);
}

function hasGroupIndicator(cluster: HTMLElement): boolean {
  const clusterText = collapseWhitespace(cluster.textContent);
  if (hasGroupTextIndicator(clusterText)) {
    return true;
  }

  if (looksLikeParticipantList(participantNameText(cluster))) {
    return true;
  }

  const avatars = cluster.querySelectorAll(SELECTORS.participantAvatars);
  return avatars.length > 1;
}

function collectRosterRefs(root: HTMLElement, doc: Document): RosterResult | null {
  const cluster = findRosterCluster(root);
  if (!cluster) return null;
  if (hasGroupIndicator(cluster)) return null;

  const selfSlugValue = getSelfSlug(doc);
  const refs: ProfileReference[] = [];
  const seen = new Set<string>();

  for (const anchor of cluster.querySelectorAll<HTMLAnchorElement>(SELECTORS.participantLinks)) {
    pushProfileReference(refs, seen, anchor.getAttribute('href'), anchor, selfSlugValue);
  }

  if (refs.length !== 1) return null;

  const signature = refs.map((ref) => ref.url).sort().join('|');
  return { refs, signature };
}

function stripEmoji(value: string): string {
  return value
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B00}-\u{2BFF}]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Identity comparison key for a contact name. Uses the same whitespace and
 * emoji handling as `findContactName`, then lowercases so the sidebar title and
 * the detected roster name compare case-insensitively.
 */
export function normalizeContactName(value: string | null | undefined): string {
  return stripEmoji(collapseWhitespace(value ?? '')).toLowerCase();
}

function findContactName(element: Element): string {
  for (const selector of SELECTORS.participantNames) {
    const title = element.querySelector<HTMLElement>(selector)?.textContent ?? null;
    const name = stripEmoji(collapseWhitespace(title));
    if (name) {
      return name.slice(0, 120);
    }
  }
  const alt = element.querySelector(SELECTORS.participantAvatars)?.getAttribute('alt');
  if (alt) {
    return stripEmoji(collapseWhitespace(alt)).slice(0, 120);
  }
  const ownAlt = element.getAttribute('alt');
  if (ownAlt) {
    return stripEmoji(collapseWhitespace(ownAlt)).slice(0, 120);
  }
  const text = collapseWhitespace(element.textContent);
  if (text && !text.includes('/in/')) {
    return stripEmoji(text.split(/[·|]/)[0] ?? '').slice(0, 120);
  }
  return '';
}

export function getSelfName(doc: Document): string {
  const image = doc.querySelector<HTMLElement>(SELECTORS.selfName);
  const alt = image?.getAttribute('alt') ?? '';
  return stripEmoji(collapseWhitespace(alt)).slice(0, 120);
}

export function rosterSignature(root: HTMLElement, doc: Document): string | null {
  return collectRosterRefs(root, doc)?.signature ?? null;
}

/**
 * True when the visible roster is a group conversation. `rosterSignature` is
 * null for groups as well as for unreadable rosters, so callers must check this
 * separately: a group is a deliberate skip, while an unreadable roster is a
 * failed thread read.
 */
export function isGroupThread(root: HTMLElement): boolean {
  const cluster = findRosterCluster(root);
  return cluster !== null && hasGroupIndicator(cluster);
}

export function detectConversation(doc: Document): ConversationDetection {
  const url = doc.location.href;
  if (!isConversationThread(url)) {
    return { kind: 'none' };
  }
  const root = findThreadRoot(doc);
  if (!root) {
    noteSelectorMismatch(url);
    return { kind: 'none' };
  }
  const roster = collectRosterRefs(root, doc);
  if (!roster || roster.refs.length !== 1) {
    return { kind: 'none' };
  }
  const ref = roster.refs[0];
  if (!ref) {
    return { kind: 'none' };
  }
  return {
    kind: 'conversation',
    contact: { contactName: findContactName(ref.element), contactUrl: ref.url },
  };
}

function noteSelectorMismatch(url: string): void {
  if (mismatchState?.url === url) {
    mismatchState.misses += 1;
  } else {
    mismatchState = { url, misses: 1 };
  }
  if (mismatchState.misses === 3) {
    console.warn(`[jarvis-sync] SELECTOR_MISMATCH: no visible thread root matched for ${url}`);
  }
}

export function resetSelectorMismatchState(): void {
  mismatchState = null;
}
