import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * Tells this account's plugins that a scope moved to it (Core API 0.3.45, hook `onScopeTransfer`).
 *
 * The applied ScopeAccountTransfer rows are the durable source: the receiving runtime delivers each one it has
 * not delivered yet, when it starts and then on a timer, so a bot that was stopped during "Move a community"
 * hears about it on its next start. A transfer is marked delivered after the dispatch returns, so a crash in
 * between delivers it again (plugins treat a repeated transferId as a no-op). A rolled-back transfer is not
 * delivered. Plugin hook failures are audited by the dispatcher (plugin.hook.failed) and not retried.
 */
export const SCOPE_TRANSFER_NOTICES_PREFIX = 'runtime.scopeTransferNotices.v1.';
const LOOKBACK_MS = 30 * 86_400_000;
const KEEP_DELIVERED = 200;

type Db = Pick<PrismaClient, 'scopeAccountTransfer' | 'whatsAppAccount' | 'botSetting'>;

export interface ScopeTransferNotice {
  scopeId: string;
  transferId: string;
  fromRuntimeBindingId: string;
  toRuntimeBindingId: string;
  fromBotIdentityId?: string | undefined;
  toBotIdentityId?: string | undefined;
  transferredAt: Date;
}

type Delivered = { transferId: string; deliveredAt: string };

function parseDelivered(value: unknown): Delivered[] {
  const list = (value as { delivered?: unknown } | null)?.delivered;
  return Array.isArray(list)
    ? list.flatMap((entry): Delivered[] => entry && typeof entry.transferId === 'string'
      ? [{ transferId: entry.transferId, deliveredAt: String(entry.deliveredAt ?? '') }] : [])
    : [];
}

export class ScopeTransferNotices {
  private running: Promise<number> | undefined;

  constructor(private readonly options: {
    db: Db;
    bindingId: string;
    dispatch(notice: ScopeTransferNotice): Promise<void>;
    now?: (() => Date) | undefined;
    logger?: { info(object: unknown, message: string): void; error(object: unknown, message: string): void } | undefined;
  }) {}

  private get key() {
    return SCOPE_TRANSFER_NOTICES_PREFIX + this.options.bindingId;
  }

  /** Delivers every applied transfer to this binding not delivered yet; returns how many it delivered. */
  deliverPending(): Promise<number> {
    // One pass at a time: the start-up pass and the timer must not deliver the same transfer twice at once.
    this.running ??= this.pass().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async pass(): Promise<number> {
    const { db, bindingId } = this.options;
    const now = this.options.now?.() ?? new Date();
    const transfers = await db.scopeAccountTransfer.findMany({
      where: { toBindingId: bindingId, status: 'applied', appliedAt: { gte: new Date(now.getTime() - LOOKBACK_MS) } },
      orderBy: { appliedAt: 'asc' },
      select: { id: true, scopeId: true, fromBindingId: true, toBindingId: true, fromAccountId: true, toAccountId: true, appliedAt: true }
    });
    if (!transfers.length) return 0;
    const row = await db.botSetting.findUnique({ where: { key: this.key } });
    let delivered = parseDelivered(row?.valueJson);
    const done = new Set(delivered.map((entry) => entry.transferId));
    const pending = transfers.filter((transfer) => !done.has(transfer.id));
    if (!pending.length) return 0;
    const accounts = await db.whatsAppAccount.findMany({
      where: { id: { in: [...new Set(pending.flatMap((transfer) => [transfer.fromAccountId, transfer.toAccountId]))] } },
      select: { id: true, identityId: true }
    });
    const identityOf = new Map(accounts.map((account) => [account.id, account.identityId ?? undefined]));
    let count = 0;
    for (const transfer of pending) {
      const notice: ScopeTransferNotice = {
        scopeId: transfer.scopeId,
        transferId: transfer.id,
        fromRuntimeBindingId: transfer.fromBindingId,
        toRuntimeBindingId: transfer.toBindingId,
        ...(identityOf.get(transfer.fromAccountId) ? { fromBotIdentityId: identityOf.get(transfer.fromAccountId) } : {}),
        ...(identityOf.get(transfer.toAccountId) ? { toBotIdentityId: identityOf.get(transfer.toAccountId) } : {}),
        transferredAt: transfer.appliedAt ?? now
      };
      try {
        await this.options.dispatch(notice);
      } catch (error) {
        // Not marked delivered: the next pass tries again.
        this.options.logger?.error({ transferId: transfer.id, scopeId: transfer.scopeId, error: error instanceof Error ? error.message : String(error) },
          'Scope transfer notice failed');
        continue;
      }
      delivered = [...delivered, { transferId: transfer.id, deliveredAt: now.toISOString() }].slice(-KEEP_DELIVERED);
      const valueJson = { version: 1, delivered } as unknown as Prisma.InputJsonValue;
      await db.botSetting.upsert({ where: { key: this.key }, create: { key: this.key, valueJson }, update: { valueJson } });
      this.options.logger?.info({ transferId: transfer.id, scopeId: transfer.scopeId }, 'Scope transfer notice delivered');
      count += 1;
    }
    return count;
  }
}
