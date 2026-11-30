/**
 * Operator CLI: move a scope to another bot account, keeping its ID.
 *
 *   node dist/src/tools/scopeAccountTransfer.js plan     --scope <id> --to-binding <runtimeBindingId>
 *   node dist/src/tools/scopeAccountTransfer.js apply    --scope <id> --to-binding <id> --fingerprint <plan fingerprint> --actor <who> --reason <why>
 *   node dist/src/tools/scopeAccountTransfer.js rollback --transfer <id> --actor <who> --reason <why>
 *
 * `plan` only reads. `apply` refuses unless the scope still matches the reviewed plan fingerprint and
 * the plan has no blockers. Plugin jobs and plugin databases move in their own steps.
 */
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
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
      reason: { type: 'string' }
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
    } else {
      throw new Error('Usage: scopeAccountTransfer <plan|apply|rollback> …');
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
