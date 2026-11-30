/**
 * Operator CLI: move a scope to another bot account, keeping its ID.
 *
 *   node dist/src/tools/scopeAccountTransfer.js plan     --scope <id> --to-binding <runtimeBindingId>
 *   node dist/src/tools/scopeAccountTransfer.js apply    --scope <id> --to-binding <id> --fingerprint <plan fingerprint> --actor <who> --reason <why>
 *   node dist/src/tools/scopeAccountTransfer.js rollback --transfer <id> --actor <who> --reason <why>
 *
 * Account replacement (the source bot is retired as a whole), after apply:
 *   … data-plan  --from-account <id> --to-account <id> [--watch <scopeId,…>]   plugin databases of both accounts
 *   … data-adopt --from-account <id> --to-account <id> --label <name>        target adopts the source's plugin data (backup kept)
 *   … jobs-plan  --from-binding <id> --scope <id>
 *   … jobs-move  --transfer <id> [--drop <pluginId:jobName,…>]              the scope's queued plugin jobs to the target queue
 *   … copy-activity --scope <copy id> --since <ISO>
 *   … copy-remove   --copy <copy id> --into <scope id> --actor <who> --reason <why>
 *
 * `plan` only reads. `apply` refuses unless the scope still matches the reviewed plan fingerprint and
 * the plan has no blockers. Plugin jobs and plugin databases move in their own steps.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { Queue } from 'bullmq';
import { createRedisConnection } from '../platform/jobs/queue';
import {
  adoptPluginDatabases,
  moveScopeJobs,
  planPluginDataAdoption,
  planScopeJobs,
  removeScopeCopy,
  scopeCopyActivity
} from '../platform/governance/scopes/accountReplacement';
import {
  applyScopeAccountTransfer,
  planScopeAccountTransfer,
  rollbackScopeAccountTransfer
} from '../platform/governance/scopes/scopeAccountTransfer';

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      scope: { type: 'string' },
      'to-binding': { type: 'string' },
      fingerprint: { type: 'string' },
      transfer: { type: 'string' },
      actor: { type: 'string' },
      reason: { type: 'string' },
      'from-account': { type: 'string' },
      'to-account': { type: 'string' },
      'from-binding': { type: 'string' },
      watch: { type: 'string' },
      label: { type: 'string' },
      since: { type: 'string' },
      copy: { type: 'string' },
      into: { type: 'string' },
      drop: { type: 'string' }
    }
  });
  const command = positionals[0];
  const required = (name: keyof typeof values): string => {
    const value = values[name]?.trim();
    if (!value) throw new Error(`--${name} is required for ${command}.`);
    return value;
  };
  const db = new PrismaClient();
  try {
    let result: unknown;
    if (command === 'plan') {
      result = await planScopeAccountTransfer(db, { scopeId: required('scope'), toBindingId: required('to-binding') });
    } else if (command === 'apply') {
      result = await applyScopeAccountTransfer(db, {
        scopeId: required('scope'), toBindingId: required('to-binding'), fingerprint: required('fingerprint'),
        actor: required('actor'), reason: required('reason')
      });
    } else if (command === 'rollback') {
      result = await rollbackScopeAccountTransfer(db, { transferId: required('transfer'), actor: required('actor'), reason: required('reason') });
    } else if (command === 'data-plan' || command === 'data-adopt') {
      const rootDir = process.env.PLUGIN_DATABASE_DIR || '/app/data/plugin-databases';
      result = command === 'data-plan'
        ? await planPluginDataAdoption(db, { rootDir, fromAccountId: required('from-account'), toAccountId: required('to-account'),
          watchScopeIds: (values.watch ?? '').split(',').map((id) => id.trim()).filter(Boolean) })
        : await adoptPluginDatabases(db, { rootDir, fromAccountId: required('from-account'), toAccountId: required('to-account'), label: required('label') });
    } else if (command === 'jobs-plan' || command === 'jobs-move') {
      const queue = (bindingId: string) => new Queue(`bot-jobs.${bindingId}`, { connection: createRedisConnection({ REDIS_URL: process.env.REDIS_URL ?? '' }) });
      if (command === 'jobs-plan') {
        const source = queue(required('from-binding'));
        try { result = await planScopeJobs(source, [required('scope')]); } finally { await source.close(); }
      } else {
        const transfer = await db.scopeAccountTransfer.findUniqueOrThrow({ where: { id: required('transfer') } });
        if (transfer.status !== 'applied') throw new Error(`Transfer ${transfer.id} is ${transfer.status}.`);
        const receipt = transfer.receiptJson as { groupMap?: Record<string, string> } | null;
        const [source, target] = [queue(transfer.fromBindingId), queue(transfer.toBindingId)];
        try {
          result = await moveScopeJobs({ source, target, scopeIds: [transfer.scopeId], groupMap: new Map(Object.entries(receipt?.groupMap ?? {})),
            drop: new Set((values.drop ?? '').split(',').map((type) => type.trim()).filter(Boolean)) });
        } finally { await Promise.all([source.close(), target.close()]); }
      }
    } else if (command === 'copy-activity') {
      result = await scopeCopyActivity(db, required('scope'), new Date(required('since')));
    } else if (command === 'copy-remove') {
      await removeScopeCopy(db, { copyScopeId: required('copy'), intoScopeId: required('into'), actor: required('actor'), reason: required('reason') });
      result = { removed: values.copy };
    } else {
      throw new Error('Usage: scopeAccountTransfer <plan|apply|rollback|data-plan|data-adopt|jobs-plan|jobs-move|copy-activity|copy-remove> …');
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await db.$disconnect();
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
