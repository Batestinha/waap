/**
 * Core API 0.3.42: waap's paced private delivery, seen from a plugin.
 *
 * A plugin queues private messages with `message.sendText` (an `idempotencyKey`, and optionally
 * `deliverBy` plus `privateDeliveryFallback`). waap's private-message limits pace them; nothing is
 * dropped silently. This reads back where each of the plugin's own messages stands, so a panel can
 * show "12 sent, 3 waiting until 14:20, 1 posted in the group instead".
 */
export type PrivateDeliveryState =
  /** Queued, not yet attempted. */
  | 'queued'
  /** Held by the private-message limits until `heldUntil`; it goes out then. */
  | 'held'
  /** A transport failure; retried at `nextAttemptAt`. */
  | 'retrying'
  | 'sent'
  /** Failed for good (not a deadline). */
  | 'failed'
  /** Passed `deliverBy` while held and was posted in the fallback group instead. */
  | 'fell-back'
  /** Passed `deliverBy` while held, with no fallback: dropped. */
  | 'expired'
  /** No message with that key from this plugin in this scope. */
  | 'unknown';

export interface PrivateDeliveryStatus {
  idempotencyKey: string;
  state: PrivateDeliveryState;
  /** ISO time a held or retrying message is next attempted. */
  nextAttemptAt?: string | undefined;
  /** ISO time it (or its group fallback) was sent. */
  sentAt?: string | undefined;
}

/** Statuses for the plugin's own idempotency keys in a scope where it is enabled (at most 500). */
export type PluginPrivateDeliveryStatus = (scopeId: string, idempotencyKeys: readonly string[]) => Promise<PrivateDeliveryStatus[]>;

/**
 * Core API 0.3.61: how long private messages to these people would take under the bot's private-message
 * limits, if they were queued now. waap replays its own rules on a copy of the account's state (its crew
 * included), after the private messages already waiting; nothing is reserved or sent. The plugin decides
 * whether that is soon enough.
 */
export interface PrivateDeliveryEstimateRecipient {
  /** The private chat the plugin would send to (as in `message.sendText`). */
  chatId: string;
  /** Messages for this person, sent one after another (1–10, default 1). */
  messages?: number | undefined;
}

export interface PrivateDeliveryEstimate {
  /** When the estimate was made (ISO). */
  estimatedAt: string;
  recipients: Array<{
    chatId: string;
    /**
     * Whether the person has ever written to the bot privately: waap's limits treat those who have more
     * lightly (spacing only) than those who never contacted the bot.
     */
    contactedBot: boolean;
    /** When their last message would go out (ISO), or null when not before `horizonEnd`. */
    deliveredBy: string | null;
  }>;
  /** How many of these people never contacted the bot. */
  neverContactedBot: number;
  /** When the last of them would be delivered (ISO), or null when someone isn't before `horizonEnd`. */
  allDeliveredBy: string | null;
  /** Private messages already waiting on the bot, which go first. */
  queuedAhead: number;
  /** How far the estimate looks (ISO); waap looks 7 days ahead. */
  horizonEnd: string;
  /** WhatsApp throttled the bot: messages to people who never contacted it wait at least until then (ISO). */
  pausedUntil?: string | undefined;
}

/** At most 500 recipients, in a scope where the plugin is enabled. */
export type PluginPrivateDeliveryEstimate = (scopeId: string, recipients: readonly PrivateDeliveryEstimateRecipient[]) => Promise<PrivateDeliveryEstimate>;
