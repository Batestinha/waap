import { OutboxStatus, type PrismaClient } from '@prisma/client';
import type { PluginPrivateDeliveryStatus, PrivateDeliveryStatus } from '../../../packages/plugin-sdk/src/private-delivery';

const MAX_KEYS = 500;
const FALLBACK_SUFFIX = ':deliver-by-fallback';
/** Worker bots: an employer row handed to a crew worker continues as `<key>:crew` on the worker's binding. */
const CREW_SUFFIX = ':crew';
const CREW_HANDOFF_NOTE = 'Handed to crew worker ';

/**
 * A plugin's view of its own queued private messages (Core API 0.3.42). It reads only outbox rows the
 * plugin itself queued in that scope (their dedupe keys carry the plugin and scope), on this binding.
 */
export function createPrivateDeliveryStatus(input: {
  db: Pick<PrismaClient, 'outboxMessage'>;
  runtimeBindingId: string;
  pluginId: string;
  sharedBindingIds?: string[] | ((scope: string) => string[] | undefined) | undefined;
  enabledFor: (scopeId: string) => Promise<boolean>;
}): PluginPrivateDeliveryStatus {
  return async (scopeId, idempotencyKeys) => {
    const keys = [...new Set(idempotencyKeys.map((key) => key.trim()).filter(Boolean))];
    if (keys.length > MAX_KEYS) throw new Error(`privateDeliveryStatus accepts at most ${MAX_KEYS} keys.`);
    if (!keys.length || !await input.enabledFor(scopeId)) return keys.map((idempotencyKey) => ({ idempotencyKey, state: 'unknown' }));
    const prefix = `plugin:${input.pluginId}:${scopeId}:`;
    const dedupeKeys = keys.flatMap((key) => [prefix + key, prefix + key + FALLBACK_SUFFIX]);
    const crewKeys = keys.flatMap((key) => [prefix + key + CREW_SUFFIX, prefix + key + CREW_SUFFIX + FALLBACK_SUFFIX]);
    const members = typeof input.sharedBindingIds === 'function' ? input.sharedBindingIds(scopeId) : input.sharedBindingIds;
    const rows = await input.db.outboxMessage.findMany({
      where: { OR: [{ runtimeBindingId: members ? { in: members } : input.runtimeBindingId, dedupeKey: { in: dedupeKeys } }, { ...(members && { runtimeBindingId: { in: members } }), dedupeKey: { in: crewKeys } }] },
      select: { dedupeKey: true, status: true, nextAttemptAt: true, sentAt: true, lastError: true }
    });
    const byKey = new Map(rows.map((row) => [row.dedupeKey, row]));
    return keys.map((idempotencyKey): PrivateDeliveryStatus => {
      const own = byKey.get(prefix + idempotencyKey);
      if (!own) return { idempotencyKey, state: 'unknown' };
      const handedOff = own.status === OutboxStatus.SENT && own.lastError?.startsWith(CREW_HANDOFF_NOTE);
      const base = prefix + idempotencyKey + (handedOff ? CREW_SUFFIX : '');
      const row = handedOff ? byKey.get(base) : own;
      if (!row) return { idempotencyKey, state: 'queued' };
      const fallback = byKey.get(base + FALLBACK_SUFFIX);
      const at = (date: Date | null) => (date ? { sentAt: date.toISOString() } : {});
      const next = (date: Date | null) => (date ? { nextAttemptAt: date.toISOString() } : {});
      switch (row.status) {
        case OutboxStatus.SENT: return { idempotencyKey, state: 'sent', ...at(row.sentAt) };
        case OutboxStatus.PENDING: return { idempotencyKey, state: 'queued' };
        case OutboxStatus.RETRYING:
          return { idempotencyKey, state: row.lastError?.startsWith('Private message held') ? 'held' : 'retrying', ...next(row.nextAttemptAt) };
        default:
          if (row.lastError?.includes('deliver-by time')) {
            return fallback
              ? { idempotencyKey, state: 'fell-back', ...at(fallback.sentAt) }
              : { idempotencyKey, state: 'expired' };
          }
          return { idempotencyKey, state: 'failed' };
      }
    });
  };
}
