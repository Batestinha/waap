#!/usr/bin/env node
import {
  OutboxDeliveryClass,
  OutboxStatus,
  PrismaClient
} from '@prisma/client';
import { resolveRuntimeBindingId } from '../src/platform/tenancy/accountTenant';

const { loadSelectedEnv } = require('./operator-console-lib.mjs') as {
  loadSelectedEnv: (repoRoot: string) => void;
};

const DEFAULT_MIN_SAMPLES = 20;
const DEFAULT_MAX_P95_MS = 3_000;
const MAX_QUERY_ROWS = 1_000;

export interface InteractiveLatencyArgs {
  since: Date;
  minSamples: number;
  maxP95Ms: number;
  runtimeBindingId?: string | undefined;
}

export interface InteractiveLatencyStore {
  list(input: {
    runtimeBindingId: string;
    since: Date;
    limit: number;
  }): Promise<Array<{ createdAt: Date; sentAt: Date; attempts: number }>>;
}

export function parseInteractiveLatencyArgs(argv: string[]): InteractiveLatencyArgs {
  let since: Date | undefined;
  let minSamples = DEFAULT_MIN_SAMPLES;
  let maxP95Ms = DEFAULT_MAX_P95_MS;
  let runtimeBindingId: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    const [key, inlineValue] = arg.split('=', 2);
    const consumedNext = inlineValue === undefined;
    const value = inlineValue ?? argv[index + 1];
    switch (key) {
      case '--since': {
        const parsed = new Date(requireValue(key, value));
        if (Number.isNaN(parsed.getTime())) {
          throw new Error('--since must be an ISO-8601 timestamp.');
        }
        since = parsed;
        break;
      }
      case '--min-samples':
        minSamples = boundedInteger(key, value, 1, MAX_QUERY_ROWS);
        break;
      case '--max-p95-ms':
        maxP95Ms = boundedInteger(key, value, 1, 60_000);
        break;
      case '--runtime-binding-id':
        runtimeBindingId = requireValue(key, value).trim();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
    if (consumedNext) {
      index += 1;
    }
  }

  if (!since) {
    throw new Error('Missing required --since ISO-8601 timestamp.');
  }
  return {
    since,
    minSamples,
    maxP95Ms,
    ...(runtimeBindingId ? { runtimeBindingId } : {})
  };
}

export async function runInteractiveLatencyCheck(input: {
  argv: string[];
  store: InteractiveLatencyStore;
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined;
}): Promise<{ samples: number; p95Ms: number; passed: boolean }> {
  const args = parseInteractiveLatencyArgs(input.argv);
  const runtimeBindingId = args.runtimeBindingId ?? resolveRuntimeBindingId();
  const rows = await input.store.list({
    runtimeBindingId,
    since: args.since,
    limit: MAX_QUERY_ROWS
  });
  if (rows.length < args.minSamples) {
    throw new Error(`Need at least ${args.minSamples} eligible INTERACTIVE samples; found ${rows.length}.`);
  }
  const dwellMs = rows.map((row) => Math.max(0, row.sentAt.getTime() - row.createdAt.getTime()));
  const p95Ms = nearestRankPercentile(dwellMs, 0.95);
  const passed = p95Ms < args.maxP95Ms;
  (input.stdout ?? process.stdout).write(`${JSON.stringify({
    runtimeBindingId,
    since: args.since.toISOString(),
    samples: rows.length,
    attempts: 1,
    p95Ms,
    maxMs: Math.max(...dwellMs),
    targetP95BelowMs: args.maxP95Ms,
    passed,
    redacted: true
  }, null, 2)}\n`);
  if (!passed) {
    throw new Error(`INTERACTIVE outbox p95 ${p95Ms} ms is not below ${args.maxP95Ms} ms.`);
  }
  return { samples: rows.length, p95Ms, passed };
}

export function nearestRankPercentile(values: number[], percentile: number): number {
  if (values.length === 0 || percentile <= 0 || percentile > 1) {
    throw new Error('Percentile requires at least one value and a percentile in (0, 1].');
  }
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * percentile) - 1]!;
}

async function main(): Promise<void> {
  loadSelectedEnv(process.cwd());
  const prisma = new PrismaClient();
  try {
    await runInteractiveLatencyCheck({
      argv: process.argv.slice(2),
      store: {
        list: async ({ runtimeBindingId, since, limit }) => {
          const rows = await prisma.outboxMessage.findMany({
            where: {
              runtimeBindingId,
              deliveryClass: OutboxDeliveryClass.INTERACTIVE,
              status: OutboxStatus.SENT,
              attempts: 1,
              sentAt: { not: null },
              createdAt: { gte: since }
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: limit,
            select: { createdAt: true, sentAt: true, attempts: true }
          });
          return rows.flatMap((row) => row.sentAt
            ? [{ createdAt: row.createdAt, sentAt: row.sentAt, attempts: row.attempts }]
            : []);
        }
      }
    });
  } finally {
    await prisma.$disconnect();
  }
}

function requireValue(key: string, value?: string | undefined): string {
  if (!value) {
    throw new Error(`Missing value for ${key}.`);
  }
  return value;
}

function boundedInteger(key: string, value: string | undefined, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(requireValue(key, value), 10);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

if (process.argv[1]?.endsWith('outbox-interactive-latency.ts')) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
