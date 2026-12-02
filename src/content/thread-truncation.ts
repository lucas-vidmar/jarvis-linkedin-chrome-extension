import { isVisible } from '@/content/detect-conversation';
import { SELECTORS } from '@/content/selectors';

function isScrollable(node: HTMLElement): boolean {
  return /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY);
}

/**
 * The element that scrolls the message list: the list itself when it owns the
 * overflow, otherwise the nearest scrollable ancestor of the first day group.
 * Shared with the history loader so scrolling and truncation detection cannot
 * disagree about which element moves.
 */
export function findMessageScrollContainer(root: HTMLElement): HTMLElement | null {
  const list = root.querySelector<HTMLElement>(SELECTORS.messageList);
  if (list && isScrollable(list)) return list;
  const firstGroup = root.querySelector<HTMLElement>(SELECTORS.messageDayGroups[0]);
  if (!firstGroup) return null;
  let node: HTMLElement | null = firstGroup.parentElement;
  while (node && node !== document.body) {
    if (isScrollable(node)) return node;
    node = node.parentElement;
  }
  return null;
}

function staticVerticalInset(list: HTMLElement, firstGroup: HTMLElement): number {
  const listStyle = getComputedStyle(list);
  const childMarginTop = getComputedStyle(firstGroup).marginTop;
  return (
    (parseFloat(listStyle.paddingTop) || 0) +
    (parseFloat(listStyle.borderTopWidth) || 0) +
    (parseFloat(childMarginTop) || 0)
  );
}

function hasLoadingSentinel(list: HTMLElement): boolean {
  const firstGroup = list.querySelector<HTMLElement>(SELECTORS.messageDayGroups[0]);
  const above = firstGroup?.previousElementSibling;
  if (!above) return false;
  return (
    above.getAttribute('aria-busy') === 'true' ||
    above.querySelector(SELECTORS.messageLoadingIndicator) !== null ||
    /loading older|loading previous|loading messages|loading earlier/i.test(
      above.textContent ?? '',
    )
  );
}

/**
 * Visible "loading older messages" sentinel/spinner. The bulk queue waits for
 * this to disappear before reading the thread, so a partially loaded message
 * list is never mistaken for a complete one.
 */
export function hasMessageLoadingSentinel(root: HTMLElement): boolean {
  const list = root.querySelector<HTMLElement>(SELECTORS.messageList);
  if (!list) return false;

  for (const indicator of list.querySelectorAll<HTMLElement>(
    SELECTORS.messageLoadingIndicator,
  )) {
    if (isVisible(indicator)) return true;
  }

  const busy = list.querySelector<HTMLElement>('[aria-busy="true"]');
  if (busy && isVisible(busy)) return true;

  const firstGroup = list.querySelector<HTMLElement>(SELECTORS.messageDayGroups[0]);
  const above = firstGroup?.previousElementSibling;
  if (!above) return false;
  return (
    above.getAttribute('aria-busy') === 'true' ||
    above.querySelector(SELECTORS.messageLoadingIndicator) !== null ||
    /loading older|loading previous|loading messages|loading earlier/i.test(
      above.textContent ?? '',
    )
  );
}

export function detectThreadTruncation(root: HTMLElement): boolean {
  try {
    const list = findMessageScrollContainer(root);
    if (!list) return false;
    if (list.scrollHeight <= list.clientHeight) return false;
    const firstGroup = list.querySelector<HTMLElement>(SELECTORS.messageDayGroups[0]);
    if (!firstGroup) return false;
    const contentTop =
      firstGroup.getBoundingClientRect().top -
      list.getBoundingClientRect().top +
      list.scrollTop -
      staticVerticalInset(list, firstGroup);
    if (contentTop > 1) return true;
    return hasLoadingSentinel(list);
  } catch {
    return false;
  }
}
