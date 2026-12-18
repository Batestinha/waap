import type { TemplateMessageMentions } from './templates';
import type { FlowDefinition, FlowState } from './flow-types';
import type { TranslateFn } from './i18n';
import type { FlowPromptLock } from './flow-prompts';
import type { NormalizedMessage, TransportAdapter, PrivateDeliveryFallback, PrivateDeliveryFallbackResult } from './transport';
import type { ResolvedTemplateMessage } from './template-mentions';
type FlowSessionStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED';

/** Follow navigation links in a finite menu. Supply every visible destination before pagination. */
export function resolveFlowMenu<T>(start: T, destinations: (menu: T) => readonly T[]): T {
  const visited = new Set<T>([start]);
  let menu = start;
  for (;;) {
    const entries = destinations(menu);
    if (entries.length !== 1) return menu;
    const next = entries[0]!;
    if (visited.has(next)) return menu;
    visited.add(next);
    menu = next;
  }
}

export type FlowPromptLockHandler = (
  lock: FlowPromptLock,
  transport: TransportAdapter
) => boolean | void | Promise<boolean | void>;

export interface FlowPromptLockHandlerOptions {
  /**
   * Core API 0.3.22: typed commands sent while this menu is open pass through to the
   * command router instead of counting as an invalid answer; the menu stays open.
   */
  commandsPassThrough?: boolean | undefined;
  /**
   * Re-dispatch persisted locks during recovery and retry a lock after a
   * handler failure. Recovery is purpose-wide: every handler registered for a
   * purpose must opt in. A recoverable handler must own acknowledgement: it
   * can acknowledge after idempotent durable work, or acknowledge before a
   * non-idempotent effect to claim at-most-once execution. Changing an existing
   * purpose from ordinary to recoverable requires a versioned purpose or an
   * audited cleanup of its older ambiguous locks.
   */
  recoverLocked?: boolean | undefined;
  retryDelaysMs?: readonly number[] | undefined;
}


export interface FlowSessionSnapshot {
  ownerPluginId?: string | undefined;
  id: string;
  flowType: string;
  status: FlowSessionStatus;
  chatId: string;
  originChatId?: string | undefined;
  conversationChatId?: string | undefined;
  identityId: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  state: FlowState;
  expiresAt: Date;
}

/**
 * Owns durable flow definitions whose exact flow types share a namespace.
 * Prefixes are exclusive so a persisted session can never be claimed by two
 * independent definition factories.
 */
export interface FlowDefinitionResolverRegistration {
  ownerId: string;
  flowTypePrefix: string;
  resolve(session: FlowSessionSnapshot): Promise<FlowDefinition | undefined>;
}


export interface FlowStartResult {
  flowSessionId: string;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
  deduplicated?: boolean | undefined;
}

export interface FlowStartOrigin {
  chatId: string;
  context: 'private' | 'group';
}

export interface FlowStartOptions {
  definition: FlowDefinition;
  /** Optional validated entry step for a new session using this definition. */
  startStepId?: string | undefined;
  /** Translator for the first prompt; later delivery resolves from the durable session. */
  initialPromptTranslator?: TranslateFn | undefined;
  /** Immutable text delivered immediately before the first prompt. */
  initialPromptPreface?: string | undefined;
  initialPromptPrefaceMentions?: TemplateMessageMentions | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  /** Validated opaque choice ids for callers that already resolved a scope. */
  preselectedScopeChoiceIds?: string[] | undefined;
  initialData?: Record<string, unknown> | undefined;
  initialHistory?: string[] | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
  /** Runs after the session is durable but before its first prompt is sent. */
  onSessionCreated?: ((session: FlowSessionSnapshot) => void | Promise<void>) | undefined;
  /** Rolls back caller-owned state only when preparation fails before a durable prompt intent. */
  onSessionStartFailed?: ((session: FlowSessionSnapshot, error: unknown) => void | Promise<void>) | undefined;
}

export interface FlowStartInput extends FlowStartOptions {
  message: NormalizedMessage;
  conversationChatId?: string | undefined;
  conversationContext?: 'private' | 'group' | undefined;
}

export interface FlowPrivateContinuationStartInput extends FlowStartOptions {
  originMessage: NormalizedMessage;
  recipientWid: string;
}

/**
 * Starts a new private flow from an already-authoritative identity principal.
 * The flow engine resolves only current delivery metadata for that identity;
 * callers must not manufacture or re-derive WhatsApp addresses.
 */
export interface FlowIdentityStartInput extends FlowStartOptions {
  actorIdentityId: string;
  origin: FlowStartOrigin;
  externalIdempotencyKey: string;
}

export type FlowIdentityStartInspection =
  | { kind: 'available' }
  | { kind: 'duplicate'; session: FlowSessionSnapshot }
  | { kind: 'conflict'; session: FlowSessionSnapshot };


/** Everything a WhatsApp event card can show. waap draws it as a card, or as text when no card can be sent. */
export interface EventAnnouncementCard {
  name: string;
  description?: string | undefined;
  /** ISO 8601 with an offset. */
  startsAt: string;
  endsAt?: string | undefined;
  /** IANA time zone the times are shown in when the event goes out as text. Default: the scope's time zone. */
  timezone?: string | undefined;
  location?: string | undefined;
  /** Add a WhatsApp call link to the event; WhatsApp creates the link. */
  call?: 'voice' | 'video' | undefined;
  /** Let the people going bring guests. */
  allowGuests?: boolean | undefined;
}

/**
 * Announce an event in one enrolled group of the scope. Say what the announcement consists of; waap decides how it
 * appears and keeps it matching the event: call it again with the new details after every change.
 */
export interface EventAnnouncementInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  /** The plugin's own stable key for this event. */
  eventKey: string;
  /** The WhatsApp ID (`…@g.us`) of the enrolled group that announces it. An announced event stays in its group. */
  groupWid: string;
  card: EventAnnouncementCard;
  /**
   * What the card can't show (links, mentions, answers). Sent once, after the card, as replies to it. Left out of a
   * later call, the ones given before are kept.
   */
  extras?: ResolvedTemplateMessage[] | undefined;
  /** The whole announcement in one message, sent instead of card and extras when no card can be sent. Kept like extras. */
  fallback?: ResolvedTemplateMessage | undefined;
}

export interface EventAnnouncementStatus {
  eventKey: string;
  /** `pending` until waap has published the latest details; it keeps retrying. */
  state: 'pending' | 'published' | 'cancelled';
  presentation?: 'card' | 'text' | undefined;
}

/** Durable flow operations supplied by the host, without exposing its database. */
export interface PluginFlowEngine {
  /** Announce the owning plugin's event, or bring its announcement up to date. Repeating a call changes nothing. */
  announceEvent?(input: EventAnnouncementInput): Promise<EventAnnouncementStatus>;
  /** Cancel the owning plugin's announced event (the card shows it cancelled). An event never announced: nothing to do. */
  cancelEventAnnouncement?(scopeId: string, eventKey: string): Promise<EventAnnouncementStatus>;
  /** Attendance on the owning plugin's associated WhatsApp event. */
  getNativeEventAttendance?(scopeId: string, eventKey: string): Promise<{identityId: string; response: string; guests?: number; updatedAt: string}[]>;
  registerDefinitionResolver(registration: FlowDefinitionResolverRegistration): void;
  startFlow(input: FlowStartInput): Promise<FlowStartResult>;
  getSessionSnapshot(sessionId: string): Promise<FlowSessionSnapshot | undefined>;
  registerPromptHandler(purpose: string, handler: FlowPromptLockHandler, options?: FlowPromptLockHandlerOptions): void;
}
