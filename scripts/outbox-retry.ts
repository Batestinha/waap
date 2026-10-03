#!/usr/bin/env node
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  createOutboxDeliveryQueue,
  createOutboxWakeCallback
} from '../src/platform/outbox/outboxDeliveryQueue';
import { OutboxService } from '../src/platform/outbox/outboxService';
import { formatOutboxTarget, OpsService } from '../src/platform/operations';
import { resolveRuntimeBindingId } from '../src/platform/tenancy/accountTenant';

const { loadSelectedEnv } = require('./operator-console-lib.mjs') as {
  loadSelectedEnv: (repoRoot: string) => void;
};

export interface OutboxRetryArgs {
  id: string;
  confirm: boolean;
}

const repoRoot = process.cwd();

export function parseOutboxRetryArgs(argv: string[]): OutboxRetryArgs {
  let id: string | undefined;
  let confirm = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    const [rawKey, inlineValue] = arg.split('=', 2);
    const key = rawKey ?? '';
    const consumedNext = inlineValue === undefined;
    const value = inlineValue ?? readNextValue(argv, key, index + 1);

    switch (key) {
      case '--id':
        id = requireValue(key, value);
        break;
      case '--confirm':
        confirm = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }

    if (consumedNext && key !== '--confirm') {
      index += 1;
    }
  }

  if (!id) {
    throw new Error('Missing required --id outboxId.');
  }

  return { id, confirm };
}

export async function runOutboxRetry(input: {
  argv: string[];
  ops: Pick<OpsService, 'getOutbox'>;
  outbox: Pick<OutboxService, 'retryOutboxMessage'>;
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined;
  stderr?: Pick<NodeJS.WriteStream, 'write'> | undefined;
}): Promise<{ id: string; confirmed: boolean; outcome: 'preview' | 'queued' | 'noop' }> {
  const args = parseOutboxRetryArgs(input.argv);
  const stdout = input.stdout ?? process.stdout;
  const stderr = input.stderr ?? process.stderr;
  const row = await input.ops.getOutbox(args.id);
  if (!row) {
    throw new Error(`Outbox record not found: ${args.id}`);
  }

  if (!args.confirm) {
    if (row.status === 'PENDING') {
      stdout.write(`Outbox record ${row.id} is already pending.\n`);
      stderr.write(`${JSON.stringify({ id: row.id, confirmed: false, outcome: 'noop', redacted: true }, null, 2)}\n`);
      return { id: row.id, confirmed: false, outcome: 'noop' };
    }
    if (row.status === 'RETRYING') {
      stdout.write(`Outbox record ${row.id} is already retrying.\n`);
      stderr.write(`${JSON.stringify({ id: row.id, confirmed: false, outcome: 'noop', redacted: true }, null, 2)}\n`);
      return { id: row.id, confirmed: false, outcome: 'noop' };
    }
    if (row.status === 'SENT') {
      throw new Error(`Outbox record ${row.id} is already SENT and cannot be retried.`);
    }
    stdout.write([
      'FAILED outbox record is eligible for retry.',
      `id=${row.id}`,
      `status=${row.status}`,
      `target=${formatOutboxTarget(row)}`,
      `kind=${row.payload.kind}`,
      row.payload.textLength !== undefined ? `textLength=${row.payload.textLength}` : undefined,
      row.payload.questionLength !== undefined ? `questionLength=${row.payload.questionLength}` : undefined,
      row.payload.optionsCount !== undefined ? `options=${row.payload.optionsCount}` : undefined,
      `attempts=${row.attempts}`,
      `createdAt=${row.createdAt.toISOString()}`,
      row.sentAt ? `sentAt=${row.sentAt.toISOString()}` : 'sentAt=not-sent',
      row.lastError ? `lastError=${row.lastError}` : undefined,
      `Repeat with --confirm to queue ${row.id} through the normal outbox worker.`
    ].filter((entry): entry is string => Boolean(entry)).join('\n') + '\n');
    stderr.write(`${JSON.stringify({ id: row.id, confirmed: false, redacted: true }, null, 2)}\n`);
    return { id: row.id, confirmed: false, outcome: 'preview' };
  }

  const result = await input.outbox.retryOutboxMessage({ id: args.id });
  switch (result.kind) {
    case 'not-found':
      throw new Error(`Outbox record not found: ${result.id}`);
    case 'noop':
      switch (result.reason) {
        case 'already-sent':
          throw new Error(`Outbox record ${result.outboxId} is already SENT and cannot be retried.`);
        case 'already-pending':
          stdout.write(`Outbox record ${result.outboxId} is already pending.\n`);
          stderr.write(`${JSON.stringify({ id: result.outboxId, confirmed: true, outcome: 'noop', redacted: true }, null, 2)}\n`);
          return { id: result.outboxId, confirmed: true, outcome: 'noop' };
        case 'already-retrying':
          stdout.write(`Outbox record ${result.outboxId} is already retrying.\n`);
          stderr.write(`${JSON.stringify({ id: result.outboxId, confirmed: true, outcome: 'noop', redacted: true }, null, 2)}\n`);
          return { id: result.outboxId, confirmed: true, outcome: 'noop' };
      }
    case 'updated':
      stdout.write(
        `Outbox retry queued for ${result.outboxId}: ${result.previousStatus} -> ${result.status}. The normal outbox worker will pick it up.\n`
      );
      stderr.write(`${JSON.stringify({ id: result.outboxId, confirmed: true, outcome: 'queued', redacted: true }, null, 2)}\n`);
      return { id: result.outboxId, confirmed: true, outcome: 'queued' };
  }
}

async function main(): Promise<void> {
  loadSelectedEnv(repoRoot);
  const prisma = new PrismaClient();
  const runtimeBindingId = resolveRuntimeBindingId();
  const outboxQueue = createOutboxDeliveryQueue({
    REDIS_URL: z.string().url().parse(process.env.REDIS_URL),
    RUNTIME_BINDING_ID: runtimeBindingId
  });
  try {
    await runOutboxRetry({
      argv: process.argv.slice(2),
      ops: new OpsService(prisma),
      outbox: new OutboxService(prisma, undefined, runtimeBindingId, {
        wake: createOutboxWakeCallback(outboxQueue)
      })
    });
  } finally {
    await outboxQueue.close();
    await prisma.$disconnect();
  }
}

function requireValue(key: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`Missing value for ${key}`);
  }
  return value;
}

function readNextValue(argv: string[], key: string, index: number): string | undefined {
  if (argv[index]?.startsWith('--')) {
    throw new Error(`Missing value for ${key}`);
  }
  return argv[index];
}

if (process.argv[1] && process.argv[1].endsWith('outbox-retry.ts')) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
