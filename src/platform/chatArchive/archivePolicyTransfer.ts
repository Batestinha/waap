import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * A scope's archive settings live in the owning account's `chatArchive.policy` RuntimeSetting (`scopeIds` and
 * `scopePolicies[scopeId]`: bot messages, commands, member access, the website notice). They belong to the scope,
 * so a scope moved to another bot account takes them along. Before 12-01 a move left them behind and the new bot
 * fell back to its defaults (T&M after the 11-30 takeover: bot posts stopped being archived, member access on).
 */
export const CHAT_ARCHIVE_POLICY_KEY = 'chatArchive.policy';

type Tx = Pick<PrismaClient, 'runtimeSetting'>;
type PolicyJson = Record<string, unknown> & { scopeIds?: unknown; scopePolicies?: unknown };

/** What the target had for this scope before the move, so a rollback can put it back. */
export interface ArchivePolicyTransferReceipt {
  moved: boolean;
  targetHadRow: boolean;
  previousInScopeIds: boolean;
  previousScopePolicy: Record<string, unknown> | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function scopeEntry(policy: PolicyJson | null, scopeId: string) {
  const listed: unknown = policy?.scopeIds;
  const scopeIds = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string') : [];
  const scopePolicy = record(record(policy?.scopePolicies)?.[scopeId]);
  return { scopeIds, inScopeIds: scopeIds.includes(scopeId), scopePolicy };
}

async function readPolicy(tx: Tx, accountId: string) {
  const row = await tx.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: { whatsAppAccountId: accountId, key: CHAT_ARCHIVE_POLICY_KEY } }
  });
  return { row, policy: record(row?.valueJson) as PolicyJson | null };
}

async function writePolicy(tx: Tx, accountId: string, hadRow: boolean, policy: PolicyJson): Promise<void> {
  const valueJson = policy as Prisma.InputJsonValue;
  if (hadRow) {
    await tx.runtimeSetting.update({
      where: { whatsAppAccountId_key: { whatsAppAccountId: accountId, key: CHAT_ARCHIVE_POLICY_KEY } }, data: { valueJson }
    });
  } else {
    await tx.runtimeSetting.create({ data: { whatsAppAccountId: accountId, key: CHAT_ARCHIVE_POLICY_KEY, valueJson } });
  }
}

export async function copyProfileArchiveSettings(tx: Prisma.TransactionClient, sourceAccount: string, sourceId: string,
  targetAccount: string, destinationId: string): Promise<boolean> {
  const { policy } = await readPolicy(tx, sourceAccount);
  const entry = scopeEntry(policy, sourceId).scopePolicy;
  if (!entry) return false;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CHAT_ARCHIVE_POLICY_KEY}), hashtext(${targetAccount}))`;
  await tx.$queryRaw`SELECT id FROM "RuntimeSetting" WHERE "whatsAppAccountId"=${targetAccount} AND key=${CHAT_ARCHIVE_POLICY_KEY} FOR UPDATE`;
  const target = await readPolicy(tx, targetAccount);
  await writePolicy(tx, targetAccount, Boolean(target.row), { ...target.policy,
    scopePolicies: { ...record(target.policy?.scopePolicies), [destinationId]: entry } });
  return true;
}

/**
 * Copies the scope's archive entry from the source account's policy to the target's. `overwrite: false` keeps an
 * entry the target already has (the reconciliation of earlier moves never undoes an operator's choice).
 * The source keeps its copy: it no longer owns the scope, so the entry is inert there, and a rollback needs nothing
 * from it. A target without a policy row gets one holding only this scope's entry (its defaults stay defaults).
 */
export async function moveScopeArchivePolicy(tx: Tx, input: {
  scopeId: string; fromAccountId: string; toAccountId: string; overwrite?: boolean | undefined;
}): Promise<ArchivePolicyTransferReceipt> {
  const source = scopeEntry((await readPolicy(tx, input.fromAccountId)).policy, input.scopeId);
  const target = await readPolicy(tx, input.toAccountId);
  const current = scopeEntry(target.policy, input.scopeId);
  const receipt: ArchivePolicyTransferReceipt = {
    moved: false, targetHadRow: Boolean(target.row), previousInScopeIds: current.inScopeIds, previousScopePolicy: current.scopePolicy
  };
  if (!source.inScopeIds && !source.scopePolicy) return receipt;
  const keep = input.overwrite === false && (current.inScopeIds || current.scopePolicy);
  if (keep) return receipt;
  const next: PolicyJson = { ...(target.policy ?? {}) };
  if (source.inScopeIds && !current.inScopeIds) next.scopeIds = [...current.scopeIds, input.scopeId];
  if (source.scopePolicy) next.scopePolicies = { ...(record(target.policy?.scopePolicies) ?? {}), [input.scopeId]: source.scopePolicy };
  await writePolicy(tx, input.toAccountId, Boolean(target.row), next);
  receipt.moved = true;
  return receipt;
}

/** Puts the target's entry for the scope back as it was before the move. */
export async function restoreScopeArchivePolicy(tx: Tx, input: {
  scopeId: string; toAccountId: string; receipt: ArchivePolicyTransferReceipt | undefined;
}): Promise<void> {
  const receipt = input.receipt;
  if (!receipt?.moved) return;
  const target = await readPolicy(tx, input.toAccountId);
  if (!target.row) return;
  if (!receipt.targetHadRow) {
    await tx.runtimeSetting.delete({ where: { whatsAppAccountId_key: { whatsAppAccountId: input.toAccountId, key: CHAT_ARCHIVE_POLICY_KEY } } });
    return;
  }
  const next: PolicyJson = { ...(target.policy ?? {}) };
  const current = scopeEntry(target.policy, input.scopeId);
  next.scopeIds = receipt.previousInScopeIds
    ? [...new Set([...current.scopeIds, input.scopeId])] : current.scopeIds.filter((id) => id !== input.scopeId);
  const scopePolicies = { ...(record(target.policy?.scopePolicies) ?? {}) };
  if (receipt.previousScopePolicy) scopePolicies[input.scopeId] = receipt.previousScopePolicy;
  else delete scopePolicies[input.scopeId];
  next.scopePolicies = scopePolicies;
  await writePolicy(tx, input.toAccountId, true, next);
}

/**
 * Startup reconciliation for moves applied before transfers carried the archive settings: for each applied move
 * into this account whose scope it still owns, copy the entry when this account has none. Idempotent; audited.
 */
export async function reconcileTransferredArchivePolicies(
  db: Pick<PrismaClient, '$transaction'>,
  input: { accountId: string; actor: string }
): Promise<string[]> {
  return db.$transaction(async (tx) => {
    const moves = await tx.scopeAccountTransfer.findMany({
      where: { toAccountId: input.accountId, status: 'applied' }, orderBy: { appliedAt: 'desc' },
      select: { id: true, scopeId: true, fromAccountId: true }
    });
    const copied: string[] = [];
    const seen = new Set<string>();
    for (const move of moves) {
      if (seen.has(move.scopeId)) continue;
      seen.add(move.scopeId);
      const scope = await tx.botProfile.findUnique({ where: { id: move.scopeId }, select: { whatsAppAccountId: true } });
      if (scope?.whatsAppAccountId !== input.accountId) continue;
      const receipt = await moveScopeArchivePolicy(tx, { scopeId: move.scopeId, fromAccountId: move.fromAccountId,
        toAccountId: input.accountId, overwrite: false });
      if (!receipt.moved) continue;
      copied.push(move.scopeId);
      await tx.auditLog.create({ data: { action: 'chat_archive.policy.transfer_reconciled', scopeId: move.scopeId,
        targetJson: { transferId: move.id, fromAccountId: move.fromAccountId, toAccountId: input.accountId },
        metadataJson: { actor: input.actor } } });
    }
    return copied;
  });
}
