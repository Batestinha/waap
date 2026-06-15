#!/usr/bin/env node
import { PrismaClient, type OutboxStatus } from '@prisma/client';
import { OpsService, OUTBOX_STATUS_VALUES, parseOutboxStatus } from '../src/platform/operations';

const { loadSelectedEnv } = require('./operator-console-lib.mjs') as {
  loadSelectedEnv: (repoRoot: string) => void;
};

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

export interface OutboxStatusArgs {
  status?: string | undefined;
  limit: number;
  format: 'table' | 'jsonl';
}

export interface OutboxStatusService {
  listOutbox(input: { status?: OutboxStatus | undefined; limit: number }): Promise<{
    id: string;
    chatId: string;
    groupDisplayName?: string | undefined;
    status: string;
    attempts: number;
    createdAt: Date;
    sentAt?: Date | null | undefined;
    payload: {
      kind: string;
      textLength?: number | undefined;
      questionLength?: number | undefined;
      optionsCount?: number | undefined;
    };
    lastError?: string | null | undefined;
  }[]>;
}

const repoRoot = process.cwd();

export function parseOutboxStatusArgs(argv: string[]): OutboxStatusArgs {
  const parsed: OutboxStatusArgs = {
    limit: DEFAULT_LIMIT,
    format: 'table'
  };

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
      case '--status': {
        const status = requireValue(key, value);
        if (!parseOutboxStatus(status)) {
          throw new Error(`Invalid --status value: ${status}. Use ${OUTBOX_STATUS_VALUES.join('|')}.`);
        }
        parsed.status = parseOutboxStatus(status) ?? undefined;
        break;
      }
      case '--limit': {
        const limit = Number.parseInt(requireValue(key, value), 10);
        if (!Number.isFinite(limit) || limit < 1 || limit > MAX_LIMIT) {
          throw new Error(`Invalid --limit value. Use an integer between 1 and ${MAX_LIMIT}.`);
        }
        parsed.limit = limit;
        break;
      }
      case '--format': {
        const format = requireValue(key, value);
        if (format !== 'table' && format !== 'jsonl') {
          throw new Error(`Unsupported --format value: ${format}`);
        }
        parsed.format = format;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }

    if (consumedNext) {
      index += 1;
    }
  }

  return parsed;
}

export async function runOutboxStatus(input: {
  argv: string[];
  service: OutboxStatusService;
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined;
  stderr?: Pick<NodeJS.WriteStream, 'write'> | undefined;
}): Promise<{ rows: number; status?: string | undefined; limit: number; format: 'table' | 'jsonl' }> {
  const args = parseOutboxStatusArgs(input.argv);
  const stdout = input.stdout ?? process.stdout;
  const stderr = input.stderr ?? process.stderr;
  const rows = await input.service.listOutbox({
    ...(args.status ? { status: args.status as OutboxStatus } : {}),
    limit: args.limit
  });

  if (args.format === 'jsonl') {
    for (const row of rows) {
      stdout.write(`${JSON.stringify({
        ...row,
        createdAt: row.createdAt.toISOString(),
        ...(row.sentAt ? { sentAt: row.sentAt.toISOString() } : { sentAt: null })
      })}\n`);
    }
  } else {
    if (rows.length === 0) {
      stdout.write('No outbox records matched.\n');
    } else {
      stdout.write([
        'id status target kind attempts createdAt sentAt error',
        ...rows.map((row) => [
          row.id,
          row.status,
          row.groupDisplayName ? `${row.groupDisplayName}(${row.chatId})` : row.chatId,
          describePayload(row.payload),
          String(row.attempts),
          row.createdAt.toISOString(),
          row.sentAt ? row.sentAt.toISOString() : 'not-sent',
          row.lastError ?? '-'
        ].join(' | '))
      ].join('\n') + '\n');
    }
  }

  stderr.write(`${JSON.stringify({
    rows: rows.length,
    filters: {
      ...(args.status ? { status: args.status } : {}),
      limit: args.limit
    },
    format: args.format,
    redacted: true
  }, null, 2)}\n`);

  return {
    rows: rows.length,
    ...(args.status ? { status: args.status } : {}),
    limit: args.limit,
    format: args.format
  };
}

async function main(): Promise<void> {
  loadSelectedEnv(repoRoot);
  const prisma = new PrismaClient();
  try {
    await runOutboxStatus({
      argv: process.argv.slice(2),
      service: new OpsService(prisma)
    });
  } finally {
    await prisma.$disconnect();
  }
}

function describePayload(payload: {
  kind: string;
  textLength?: number | undefined;
  questionLength?: number | undefined;
  optionsCount?: number | undefined;
}): string {
  return [
    payload.kind,
    payload.textLength !== undefined ? `text=${payload.textLength}` : undefined,
    payload.questionLength !== undefined ? `question=${payload.questionLength}` : undefined,
    payload.optionsCount !== undefined ? `options=${payload.optionsCount}` : undefined
  ].filter((entry): entry is string => Boolean(entry)).join(',');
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

if (process.argv[1] && process.argv[1].endsWith('outbox-status.ts')) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
