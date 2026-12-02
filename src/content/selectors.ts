/**
 * LinkedIn DOM selectors: the single source of truth.
 *
 * LinkedIn is a single-page app and changes its markup without notice. Keep
 * every LinkedIn selector in this file (extension-owned `[data-jarvis-*]`
 * selectors may stay next to the UI that owns them) so a DOM change is one
 * reviewable edit instead of a hunt through content modules.
 *
 * Conventions:
 * - Array entries are fallbacks in priority order. Prefer stable structures,
 *   `aria-*` attributes and `href` patterns over generated class names, and
 *   keep an older fallback when adding a new one.
 * - Do not broaden a selector to "anything that looks close". A false positive
 *   on a thread can attribute messages to the wrong contact; a false positive
 *   on a conversation row can select the wrong thread.
 * - Add or update a DOM fixture in `src/content/test-fixtures/linkedin-dom.ts`
 *   and a test beside the module that consumes the selector. Fixtures use
 *   literal markup on purpose so the test fails when a selector drifts.
 */

export const SELECTORS = {
  // -------------------------------------------------------------------------
  // Open thread (1:1 conversation view)
  // -------------------------------------------------------------------------

  /** Visible thread containers, most-specific first. */
  threadRoots: [
    'main .msg-thread',
    '.msg-thread',
  ],
  /** Title bar that holds the participant roster. */
  rosterClusters: [
    '.msg-title-bar',
  ],
  /** Signed-in user's profile link and display name in the global nav. */
  selfSource: '.global-nav__me a[href*="/in/"]',
  selfName: '.global-nav__me img[alt]',
  /** Participant profile links and display-name headings in the roster. */
  participantLinks: 'a.msg-thread__link-to-profile, a[href*="/in/"]',
  participantNames: ['h2.msg-entity-lockup__entity-title', 'span.msg-entity-lockup__entity-title'],
  participantAvatars: 'img[alt]',
  /** Headline/detail text sits inside the same profile link as the name. */
  threadSubtitles: [
    '.msg-entity-lockup__entity-subtitle',
    '.msg-entity-lockup__entity-detail',
  ],
  /** Where the Sync button is mounted in the thread title bar. */
  actionRowTargets: [
    '.msg-title-bar__title-bar-title',
  ],

  // -------------------------------------------------------------------------
  // Message extraction / truncation
  // -------------------------------------------------------------------------

  /** Scrollable message list (used to decide whether history is truncated). */
  messageList: '.msg-s-message-list',
  /** Spinner/busy marker LinkedIn renders while older messages load. */
  messageLoadingIndicator: '[role="progressbar"], .artdeco-spinner',
  messageDayGroups: [
    '.msg-s-message-list__event',
  ],
  messageDayHeader: ['time.msg-s-message-list__time-heading'],
  messageRows: [
    '.msg-s-event-listitem',
  ],
  messageText: [
    'p.msg-s-event-listitem__body',
  ],
  messageTimestamp: ['time.msg-s-message-group__timestamp'],
  contactMessageMarkers: [
    '.msg-s-event-listitem--other',
  ],
  /**
   * Non-message chrome removed before falling back to a message row's full
   * text. Keeping this list here means the fallback cannot drift from the
   * canonical message selectors above.
   */
  messageTextCleanup:
    'time, button, [aria-label], .msg-s-event-listitem__link, .msg-s-message-group__meta',

  // -------------------------------------------------------------------------
  // Conversation list (bulk sync)
  // -------------------------------------------------------------------------

  /** Conversation-list containers, most-specific first. */
  conversationListContainers: [
    '.msg-conversations-container__conversations-list',
    '.msg-conversations-container',
  ],
  /** One row per conversation, including virtualized/re-rendered rows. */
  conversationRows: [
    '.msg-conversation-listitem',
    'li[class*="conversation-listitem"]',
  ],
  /** The row link carries the thread id; prefer it over visible text. */
  conversationThreadLinks: 'a[href*="/messaging/thread/"]',
  /** Row title used for labels ("currently processing", group detection). */
  conversationRowTitles: [
    '.msg-conversation-listitem__participant-names',
    '.msg-conversation-card__participant-names',
    'h3[class*="participant-names"]',
  ],
  /** Profile links are a stable href-based fallback for a row's name. */
  conversationRowProfileLinks: 'a[href*="/in/"]',
  /** Row avatar(s); more than one is an existing group-thread signal. */
  conversationRowAvatars: [
    'img.msg-conversation-listitem__participant-picture',
    'img.presence-entity__image',
    'img[alt]',
  ],
  /** Markers LinkedIn renders for group conversations. */
  conversationRowGroupIndicators: [
    '.msg-facepile-grid',
    '[class*="facepile"]',
    '.msg-conversation-listitem__participant-pictures--group',
  ],
  /** Element that hosts the bulk-selection checkbox overlay for a row. */
  conversationRowMounts: [
    '.msg-conversation-listitem__link',
    '.msg-conversation-card',
    '.msg-conversation-listitem',
  ],
} as const;
