/**
 * Core API 0.3.42: WABP's paced private delivery, seen from a plugin.
 *
 * A plugin queues private messages with `message.sendText` (an `idempotencyKey`, and optionally
 * `deliverBy` plus `privateDeliveryFallback`). WABP's private-message limits pace them; nothing is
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
