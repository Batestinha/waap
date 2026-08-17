#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  preflightNewPrivateArtifactDestination,
  readPrivateCanonicalArtifact,
  writeNewPrivateArtifacts
} from '@topomare/migration-tools';
import { z } from 'zod';
import { captureFrozenWabpSourceReceipts } from './frozen-wabp-source-exporter.js';

const MAX_DATABASE_URL_BYTES = 16 * 1024;

const cliSchema = z.object({
  databaseUrlFile: z.string().min(1),
  galleryRoot: z.string().min(1),
  postgresReceiptOutput: z.string().min(1),
  galleryReceiptOutput: z.string().min(1)
}).strict();

type CliOptions = z.infer<typeof cliSchema>;

const valueFlags = {
  '--database-url-file': 'databaseUrlFile',
  '--gallery-root': 'galleryRoot',
  '--postgres-receipt-output': 'postgresReceiptOutput',
  '--gallery-receipt-output': 'galleryReceiptOutput'
} as const;

export function parseReceiptCliArguments(argv: readonly string[]): CliOptions {
  const values: Partial<Record<keyof CliOptions, string>> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const field = valueFlags[flag as keyof typeof valueFlags];
    if (!field || values[field] !== undefined) {
      throw new Error('Invalid WABP freeze-receipt capture invocation.');
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error('Invalid WABP freeze-receipt capture invocation.');
    }
    values[field] = value;
    index += 1;
  }
  const parsed = cliSchema.parse(values);
  if (parsed.postgresReceiptOutput === parsed.galleryReceiptOutput) {
    throw new Error('WABP freeze-receipt outputs must be distinct.');
  }
  return parsed;
}

interface ReceiptCliDependencies {
  createDb(databaseUrl: string): PrismaClient;
  writeStdout(message: string): void;
}

const defaultDependencies: ReceiptCliDependencies = {
  createDb: (databaseUrl) => new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
  writeStdout: (message) => process.stdout.write(message)
};

export async function runReceiptCli(
  argv: readonly string[],
  dependencies: ReceiptCliDependencies = defaultDependencies
): Promise<void> {
  const options = parseReceiptCliArguments(argv);
  await Promise.all([
    preflightNewPrivateArtifactDestination(options.postgresReceiptOutput),
    preflightNewPrivateArtifactDestination(options.galleryReceiptOutput)
  ]);
  const databaseUrl = parseDatabaseUrl((await readPrivateCanonicalArtifact({
    path: options.databaseUrlFile,
    maximumBytes: MAX_DATABASE_URL_BYTES
  })).canonicalPayload);
  const db = dependencies.createDb(databaseUrl);
  try {
    const receipts = await captureFrozenWabpSourceReceipts({
      db,
      galleryRoot: options.galleryRoot
    });
    await writeNewPrivateArtifacts([
      {
        path: options.postgresReceiptOutput,
        canonicalPayload: receipts.postgresReceiptCanonicalPayload,
        expectedSha256: receipts.postgresReceiptSha256
      },
      {
        path: options.galleryReceiptOutput,
        canonicalPayload: receipts.galleryReceiptCanonicalPayload,
        expectedSha256: receipts.galleryReceiptSha256
      }
    ]);
  } finally {
    await db.$disconnect();
  }
  dependencies.writeStdout('WABP coordinated-freeze receipts written securely\n');
}

function parseDatabaseUrl(payload: string): string {
  const value = payload.trim();
  if (value.length === 0 || value.includes('\n') || value.includes('\r')) {
    throw new Error('The private source database URL is invalid.');
  }
  const parsed = new URL(value);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('The private source database URL must use PostgreSQL.');
  }
  return value;
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  runReceiptCli(process.argv.slice(2)).catch(() => {
    process.stderr.write('WABP freeze-receipt capture failed\n');
    process.exitCode = 1;
  });
}
