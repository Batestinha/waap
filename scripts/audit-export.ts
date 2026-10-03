#!/usr/bin/env node
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { AuditService, type AuditEventRecord } from '../src/platform/audit';
import { redactAuditValue } from '../src/platform/audit/redaction';

const { loadSelectedEnv } = require('./operator-console-lib.mjs') as {
  loadSelectedEnv: (repoRoot: string) => void;
};

export interface AuditExportArgs {
  since: string;
  until: string;
  action?: string | undefined;
  actorWid?: string | undefined;
  target?: string | undefined;
  outPath: string;
  format: 'jsonl' | 'csv';
}

export interface AuditExportService {
  exportAuditEvents(
    input: {
      since: Date;
      until: Date;
      action?: string | undefined;
      actorWid?: string | undefined;
      target?: string | undefined;
    },
    onEvent: (event: AuditEventRecord) => Promise<void> | void,
    batchSize?: number
  ): Promise<number>;
}

const repoRoot = resolve(process.cwd());
const BANNED_OUTPUT_SEGMENTS = new Set(['wwebjs_auth', 'wwebjs_cache', 'data', 'logs', '.cache', 'cache']);

export function parseAuditExportArgs(argv: string[], cwd = process.cwd(), root = repoRoot): AuditExportArgs {
  const parsed: Partial<AuditExportArgs> & { format?: 'jsonl' | 'csv' } = {
    format: 'jsonl'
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
      case '--since':
        parsed.since = requireValue(key, value);
        break;
      case '--until':
        parsed.until = requireValue(key, value);
        break;
      case '--action':
        parsed.action = requireValue(key, value);
        break;
      case '--actor':
        parsed.actorWid = requireValue(key, value);
        break;
      case '--target':
        parsed.target = requireValue(key, value);
        break;
      case '--out':
        parsed.outPath = requireValue(key, value);
        break;
      case '--format': {
        const format = requireValue(key, value);
        if (format !== 'jsonl' && format !== 'csv') {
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

  if (!parsed.since || !parsed.until) {
    throw new Error('Both --since YYYY-MM-DD and --until YYYY-MM-DD are required.');
  }
  parseDayBoundary(parsed.since, 'since');
  parseDayBoundary(parsed.until, 'until');

  const outputPath = safeOutputPath(parsed.outPath, parsed.format ?? 'jsonl', cwd, root);
  return {
    since: parsed.since,
    until: parsed.until,
    ...(parsed.action ? { action: parsed.action } : {}),
    ...(parsed.actorWid ? { actorWid: parsed.actorWid } : {}),
    ...(parsed.target ? { target: parsed.target } : {}),
    outPath: outputPath,
    format: parsed.format ?? 'jsonl'
  };
}

export async function runAuditExport(input: {
  argv: string[];
  service: AuditExportService;
  stdout?: Pick<NodeJS.WriteStream, 'write'> | undefined;
  cwd?: string | undefined;
  root?: string | undefined;
}): Promise<{ rows: number; outPath: string; format: 'jsonl' | 'csv' }> {
  const stdout = input.stdout ?? process.stdout;
  const args = parseAuditExportArgs(input.argv, input.cwd ?? process.cwd(), input.root ?? repoRoot);
  const since = parseDayBoundary(args.since, 'since');
  const until = parseDayBoundary(args.until, 'until');

  await mkdir(dirname(args.outPath), { recursive: true });
  const stream = createWriteStream(args.outPath, { encoding: 'utf8' });

  if (args.format === 'csv') {
    stream.write(csvHeader());
  }

  try {
    const rows = await input.service.exportAuditEvents({
      since,
      until,
      ...(args.action ? { action: args.action } : {}),
      ...(args.actorWid ? { actorWid: args.actorWid } : {}),
      ...(args.target ? { target: args.target } : {})
    }, async (event) => {
      stream.write(args.format === 'csv' ? serializeCsvRow(event) : serializeJsonlRow(event));
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      stream.once('error', rejectPromise);
      stream.end(() => {
        stream.off('error', rejectPromise);
        resolvePromise();
      });
    });

    stdout.write(`${JSON.stringify({
      rows,
      outPath: args.outPath,
      format: args.format,
      filters: {
        since: args.since,
        until: args.until,
        ...(args.action ? { action: args.action } : {}),
        ...(args.actorWid ? { actor: args.actorWid } : {}),
        ...(args.target ? { target: args.target } : {})
      },
      redacted: true
    }, null, 2)}\n`);

    return {
      rows,
      outPath: args.outPath,
      format: args.format
    };
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

async function main(): Promise<void> {
  loadSelectedEnv(repoRoot);
  const prisma = new PrismaClient();
  try {
    await runAuditExport({
      argv: process.argv.slice(2),
      service: new AuditService(prisma)
    });
  } finally {
    await prisma.$disconnect();
  }
}

function parseDayBoundary(value: string, field: 'since' | 'until'): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid ${field} value: ${value}. Use YYYY-MM-DD.`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${field} value: ${value}. Use YYYY-MM-DD.`);
  }
  if (field === 'since') {
    return date;
  }
  date.setUTCDate(date.getUTCDate() + 1);
  return date;
}

function safeOutputPath(
  requestedPath: string | undefined,
  format: 'jsonl' | 'csv',
  cwd: string,
  root: string
): string {
  const basePath = requestedPath
    ? resolve(cwd, requestedPath)
    : join(root, 'exports', 'audit', `audit-${timestamp()}.${format}`);
  const absolute = extname(basePath) ? basePath : `${basePath}.${format}`;
  const segments = absolute.split(/[/\\]+/).filter(Boolean);
  if (segments.some((segment) => BANNED_OUTPUT_SEGMENTS.has(segment))) {
    throw new Error(`Unsafe audit export path: ${absolute}`);
  }
  return absolute;
}

function serializeJsonlRow(event: AuditEventRecord): string {
  return `${JSON.stringify(redactedExportRecord(event))}\n`;
}

function serializeCsvRow(event: AuditEventRecord): string {
  const record = redactedExportRecord(event);
  const columns = [
    record.id,
    record.createdAt,
    record.action,
    record.actorWid ?? '',
    record.actorDisplayName ?? '',
    record.scopeId ?? '',
    record.scopeName ?? '',
    record.groupId ?? '',
    record.groupChatId ?? '',
    record.groupDisplayName ?? '',
    JSON.stringify(record.targetJson ?? null),
    JSON.stringify(record.metadataJson ?? null)
  ];
  return `${columns.map(escapeCsv).join(',')}\n`;
}

function csvHeader(): string {
  return [
    'id',
    'createdAt',
    'action',
    'actorWid',
    'actorDisplayName',
    'scopeId',
    'scopeName',
    'groupId',
    'groupChatId',
    'groupDisplayName',
    'targetJson',
    'metadataJson'
  ].join(',') + '\n';
}

function redactedExportRecord(event: AuditEventRecord) {
  return {
    id: event.id,
    createdAt: event.createdAt.toISOString(),
    action: event.action,
    ...(event.actorWid ? { actorWid: event.actorWid } : {}),
    ...(event.actorDisplayName ? { actorDisplayName: event.actorDisplayName } : {}),
    ...(event.scopeId ? { scopeId: event.scopeId } : {}),
    ...(event.scopeName ? { scopeName: event.scopeName } : {}),
    ...(event.groupId ? { groupId: event.groupId } : {}),
    ...(event.groupChatId ? { groupChatId: event.groupChatId } : {}),
    ...(event.groupDisplayName ? { groupDisplayName: event.groupDisplayName } : {}),
    ...(event.targetJson === undefined ? {} : { targetJson: redactAuditValue(event.targetJson) }),
    ...(event.metadataJson === undefined ? {} : { metadataJson: redactAuditValue(event.metadataJson) })
  };
}

function escapeCsv(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function timestamp(): string {
  return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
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

if (process.argv[1] && process.argv[1].endsWith('audit-export.ts')) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
