/** Checked maintenance of plugin stores and queues after unit handover. */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { botJobQueueFor } from '../platform/jobs/queue';
import {
  adoptPluginDatabases,
  moveScopeJobs,
  planPluginDataAdoption,
  planScopeJobs,
  removeScopeCopy,
  scopeCopyActivity
} from '../platform/governance/scopes/accountReplacement';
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
    if (command === 'data-plan' || command === 'data-adopt') {
      const rootDir = process.env.PLUGIN_DATABASE_DIR || '/app/data/plugin-databases';
      result = command === 'data-plan'
        ? await planPluginDataAdoption(db, { rootDir, fromAccountId: required('from-account'), toAccountId: required('to-account'),
          watchUnitIds: (values.watch ?? '').split(',').map((id) => id.trim()).filter(Boolean) })
        : await adoptPluginDatabases(db, { rootDir, fromAccountId: required('from-account'), toAccountId: required('to-account'), label: required('label') });
    } else if (command === 'jobs-plan' || command === 'jobs-move') {
      const queue = (bindingId: string) => botJobQueueFor(bindingId);
      if (command === 'jobs-plan') {
        const source = queue(required('from-binding'));
        try { result = await planScopeJobs(source, [required('scope')]); } finally { await source.close(); }
      } else {
        const transfer = await db.unitAccountTransfer.findUniqueOrThrow({ where: { id: required('transfer') } });
        if (transfer.status !== 'applied') throw new Error(`Transfer ${transfer.id} is ${transfer.status}.`);
        const receipt = transfer.receiptJson as { groupMap?: Record<string, string> } | null;
        const [source, target] = [queue(transfer.fromBindingId), queue(transfer.toBindingId)];
        try {
          result = await moveScopeJobs({ source, target, unitIds: [transfer.unitId], groupMap: new Map(Object.entries(receipt?.groupMap ?? {})),
            drop: new Set((values.drop ?? '').split(',').map((type) => type.trim()).filter(Boolean)) });
        } finally { await Promise.all([source.close(), target.close()]); }
      }
    } else if (command === 'copy-activity') {
      result = await scopeCopyActivity(db, required('scope'), new Date(required('since')));
    } else if (command === 'copy-remove') {
      await removeScopeCopy(db, { copyUnitId: required('copy'), intoUnitId: required('into'), actor: required('actor'), reason: required('reason') });
      result = { removed: values.copy };
    } else {
      throw new Error('Usage: unitAccountTransfer <data-plan|data-adopt|jobs-plan|jobs-move|copy-activity|copy-remove> …');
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
