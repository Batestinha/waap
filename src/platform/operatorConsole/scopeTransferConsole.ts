import type { Prisma, PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { createRedisConnection } from '../jobs/queue';
import {
  applyScopeAccountTransfer,
  planScopeAccountTransfer,
  rollbackScopeAccountTransfer,
  type ScopeTransferReceipt, type ScopeTransferHostRoles } from '../governance/scopes/scopeAccountTransfer';
import {
  adoptPluginDatabases,
  moveScopeJobs,
  planPluginDataAdoption,
  planScopeJobs,
  removeScopeCopy,
  scopeCopyActivity
} from '../governance/scopes/accountReplacement';

/**
 * The console's "Move community to another bot" workflow (#186 steps behind the operator-console
 * actions). Every step is the same function the CLI uses; this class only resolves the console's
 * own database, Redis and plugin-database directory, and records each step's outcome so the page
 * can resume. Durable steps are dangerous catalog actions (confirm=true) and are audited by the
 * generic action endpoint.
 */
export interface ScopeTransferSteps {
  jobs?: { at: string; moved: number; skipped: number; dropped: Array<{ id: string | undefined; type: string }>; renumbered: Array<{ from: string; to: string | undefined }> } | undefined;
  data?: { at: string; targetDir: string; backupDir: string; copied: number } | undefined;
  copy?: { at: string; copyScopeId: string } | undefined;
}

const stepsKey = (transferId: string) => `scopeTransfer.steps.${transferId}`;

export class ScopeTransferConsole {
  constructor(
    private readonly db: PrismaClient,
    private readonly options: { redisUrl: string; pluginDatabaseDir: string; actor: () => string;
      /** Each binding's host roles (env + binding row), so a move cannot strand an archive website or the login-code sender. */
      hostRoles?: ((bindingId: string) => Promise<ScopeTransferHostRoles | undefined>) | undefined }
  ) {}

  /** Everything the page shows for one scope: owner, candidate bots, the plan for a chosen target, and past transfers with their step state. */
  async overview(input: { scopeId: string; toBindingId?: string | undefined }) {
    const scope = await this.db.botProfile.findUniqueOrThrow({ where: { id: input.scopeId }, select: { id: true, name: true, whatsAppAccountId: true } });
    const bindings = await this.db.runtimeBinding.findMany({
      where: { id: { startsWith: 'bot-' } },
      select: { id: true, displayName: true, whatsAppAccountId: true, desiredRunning: true, autoRecoverEnabled: true,
        account: { select: { displayName: true, phoneNumber: true } } },
      orderBy: { id: 'asc' }
    });
    const owner = bindings.filter((binding) => binding.whatsAppAccountId === scope.whatsAppAccountId);
    const transfers = await this.db.scopeAccountTransfer.findMany({
      where: { scopeId: scope.id }, orderBy: { createdAt: 'desc' }, take: 10,
      select: { id: true, status: true, fromBindingId: true, toBindingId: true, actor: true, reason: true, createdAt: true, receiptJson: true }
    });
    const steps = await this.stepsFor(transfers.map((transfer) => transfer.id));
    const plan = input.toBindingId ? await planScopeAccountTransfer(this.db, { scopeId: scope.id, toBindingId: input.toBindingId, hostRoles: this.options.hostRoles }) : null;
    const jobs = owner[0] ? await this.withQueue(owner[0].id, (queue) => planScopeJobs(queue, [scope.id])).catch(() => null) : null;
    return {
      scope,
      ownerBindings: owner.map(({ id, displayName, account }) => ({ id, displayName, account })),
      candidates: bindings.filter((binding) => binding.whatsAppAccountId !== scope.whatsAppAccountId)
        .map(({ id, displayName, account, desiredRunning, autoRecoverEnabled }) => ({ id, displayName, account, desiredRunning, autoRecoverEnabled })),
      plan,
      // Per `pluginId:jobName`; the operator picks any to drop instead of move (no host default).
      queuedJobs: jobs,
      transfers: transfers.map((transfer) => ({ ...transfer, steps: steps.get(transfer.id) ?? {} }))
    };
  }

  apply(input: { scopeId: string; toBindingId: string; fingerprint: string; reason: string }) {
    return applyScopeAccountTransfer(this.db, { ...input, actor: this.options.actor(), hostRoles: this.options.hostRoles });
  }

  rollback(input: { transferId: string; reason: string }) {
    return rollbackScopeAccountTransfer(this.db, { ...input, actor: this.options.actor() });
  }

  /** Moves the scope's queued plugin jobs for an applied transfer; offered for every transfer, not only account replacements. */
  async moveJobs(input: { transferId: string; drop?: readonly string[] | undefined }) {
    const transfer = await this.appliedTransfer(input.transferId);
    const receipt = transfer.receiptJson as Partial<ScopeTransferReceipt> | null;
    const drop = new Set(input.drop ?? []);
    const result = await this.withQueue(transfer.fromBindingId, (source) => this.withQueue(transfer.toBindingId, (target) => moveScopeJobs({
      source, target, scopeIds: [transfer.scopeId], groupMap: new Map(Object.entries(receipt?.groupMap ?? {})), drop
    })));
    await this.recordStep(transfer.id, { jobs: { at: new Date().toISOString(), ...result } });
    return result;
  }

  /** Read-only: whether the target account can adopt the source account's plugin databases (whole-account replacement). */
  async dataPlan(input: { transferId: string }) {
    const transfer = await this.appliedTransfer(input.transferId);
    return planPluginDataAdoption(this.db, { rootDir: this.options.pluginDatabaseDir, fromAccountId: transfer.fromAccountId,
      toAccountId: transfer.toAccountId, watchScopeIds: [transfer.scopeId] });
  }

  /** The target account adopts the source account's plugin databases whole; the target's files are kept as a backup. Both bots must be stopped. */
  async adoptData(input: { transferId: string }) {
    const transfer = await this.appliedTransfer(input.transferId);
    const result = await adoptPluginDatabases(this.db, { rootDir: this.options.pluginDatabaseDir, fromAccountId: transfer.fromAccountId,
      toAccountId: transfer.toAccountId, label: `transfer-${transfer.id}` });
    await this.recordStep(transfer.id, { data: result });
    return result;
  }

  copyActivity(input: { copyScopeId: string; since: string }) {
    return scopeCopyActivity(this.db, input.copyScopeId, new Date(input.since));
  }

  /** Folds a temporary copy of the scope (made while the real one was stuck on the old bot) into the transferred scope. */
  async removeCopy(input: { transferId: string; copyScopeId: string; reason: string }) {
    const transfer = await this.appliedTransfer(input.transferId);
    await removeScopeCopy(this.db, { copyScopeId: input.copyScopeId, intoScopeId: transfer.scopeId, actor: this.options.actor(), reason: input.reason });
    await this.recordStep(transfer.id, { copy: { at: new Date().toISOString(), copyScopeId: input.copyScopeId } });
    return { removed: input.copyScopeId, into: transfer.scopeId };
  }

  private async appliedTransfer(transferId: string) {
    const transfer = await this.db.scopeAccountTransfer.findUniqueOrThrow({ where: { id: transferId } });
    if (transfer.status !== 'applied') throw Object.assign(new Error(`Transfer ${transfer.id} is ${transfer.status}.`), { statusCode: 409 });
    return transfer;
  }

  private async stepsFor(transferIds: readonly string[]): Promise<Map<string, ScopeTransferSteps>> {
    if (!transferIds.length) return new Map();
    const rows = await this.db.botSetting.findMany({ where: { key: { in: transferIds.map(stepsKey) } } });
    return new Map(rows.map((row) => [row.key.slice('scopeTransfer.steps.'.length), row.valueJson as ScopeTransferSteps]));
  }

  private async recordStep(transferId: string, step: ScopeTransferSteps): Promise<void> {
    const key = stepsKey(transferId);
    const current = (await this.db.botSetting.findUnique({ where: { key } }))?.valueJson as ScopeTransferSteps | undefined;
    const value = { ...(current ?? {}), ...step } as unknown as Prisma.InputJsonValue;
    await this.db.botSetting.upsert({ where: { key }, create: { key, valueJson: value }, update: { valueJson: value } });
  }

  private async withQueue<T>(bindingId: string, run: (queue: Queue) => Promise<T>): Promise<T> {
    const queue = new Queue(`bot-jobs.${bindingId}`, { connection: createRedisConnection({ REDIS_URL: this.options.redisUrl }) });
    try { return await run(queue); } finally { await queue.close(); }
  }
}
