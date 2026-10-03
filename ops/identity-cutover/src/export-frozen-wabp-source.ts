#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { NonEmptyIdentifierSchema } from '@topomare/contracts';
import {
  preflightNewPrivateArtifactDestination,
  readCaptureEpochManifest,
  readPrivateCanonicalArtifact,
  writeNewPrivateArtifacts
} from '@topomare/migration-tools';
import { z } from 'zod';
import { exportFrozenWabpSource } from './frozen-wabp-source-exporter.js';

const MAX_DATABASE_URL_BYTES = 16 * 1024;
const MAX_HMAC_KEY_BYTES = 1024;

const cliSchema = z.object({
  captureEpochManifestPath: z.string().min(1),
  databaseUrlFile: z.string().min(1),
  galleryRoot: z.string().min(1),
  providerNamespace: NonEmptyIdentifierSchema,
  hmacKeyFile: z.string().min(1),
  evidenceOutput: z.string().min(1),
  postgresReceiptOutput: z.string().min(1),
  galleryReceiptOutput: z.string().min(1)
}).strict();

type CliOptions = z.infer<typeof cliSchema>;

const valueFlags = {
  '--capture-epoch-manifest': 'captureEpochManifestPath',
  '--database-url-file': 'databaseUrlFile',
  '--gallery-root': 'galleryRoot',
  '--provider-namespace': 'providerNamespace',
  '--wabp-join-key-file': 'hmacKeyFile',
  '--evidence-output': 'evidenceOutput',
  '--postgres-receipt-output': 'postgresReceiptOutput',
  '--gallery-receipt-output': 'galleryReceiptOutput'
} as const;

export function parseExportCliArguments(argv: readonly string[]): CliOptions {
  const values: Partial<Record<keyof CliOptions, string>> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const field = valueFlags[flag as keyof typeof valueFlags];
    if (!field || values[field] !== undefined) {
      throw new Error('Invalid WABP frozen-source export invocation.');
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error('Invalid WABP frozen-source export invocation.');
    }
    values[field] = value;
    index += 1;
  }
  const parsed = cliSchema.parse(values);
  if (new Set([
    parsed.evidenceOutput,
    parsed.postgresReceiptOutput,
    parsed.galleryReceiptOutput
  ]).size !== 3) {
    throw new Error('WABP frozen-source outputs must be distinct.');
  }
  return parsed;
}

interface ExportCliDependencies {
  createDb(databaseUrl: string): PrismaClient;
  writeStdout(message: string): void;
}

const defaultDependencies: ExportCliDependencies = {
  createDb: (databaseUrl) => new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
  writeStdout: (message) => process.stdout.write(message)
};

export async function runExportCli(
  argv: readonly string[],
  dependencies: ExportCliDependencies = defaultDependencies
): Promise<void> {
  const options = parseExportCliArguments(argv);
  await Promise.all([
    preflightNewPrivateArtifactDestination(options.evidenceOutput),
    preflightNewPrivateArtifactDestination(options.postgresReceiptOutput),
    preflightNewPrivateArtifactDestination(options.galleryReceiptOutput)
  ]);
  const captureEpoch = await readCaptureEpochManifest(options.captureEpochManifestPath);
  const hmacKeyArtifact = await readPrivateCanonicalArtifact({
    path: options.hmacKeyFile,
    maximumBytes: MAX_HMAC_KEY_BYTES
  });
  const hmacKeyHex = hmacKeyArtifact.canonicalPayload.trim();
  if (!/^[a-f0-9]{64}$/u.test(hmacKeyHex)) {
    throw new Error('The private WABP reconciliation key is invalid.');
  }
  const databaseUrl = parseDatabaseUrl((await readPrivateCanonicalArtifact({
    path: options.databaseUrlFile,
    maximumBytes: MAX_DATABASE_URL_BYTES
  })).canonicalPayload);
  const db = dependencies.createDb(databaseUrl);
  try {
    const result = await exportFrozenWabpSource({
      db,
      galleryRoot: options.galleryRoot,
      captureEpochManifestCanonicalPayload: captureEpoch.canonicalPayload,
      providerNamespace: options.providerNamespace,
      reconciliationHmacKey: Buffer.from(hmacKeyHex, 'hex')
    });
    await writeNewPrivateArtifacts([
      {
        path: options.evidenceOutput,
        canonicalPayload: result.evidenceCanonicalPayload,
        expectedSha256: result.evidenceSha256
      },
      {
        path: options.postgresReceiptOutput,
        canonicalPayload: result.postgresReceiptCanonicalPayload,
        expectedSha256: result.postgresReceiptSha256
      },
      {
        path: options.galleryReceiptOutput,
        canonicalPayload: result.galleryReceiptCanonicalPayload,
        expectedSha256: result.galleryReceiptSha256
      }
    ]);
  } finally {
    await db.$disconnect();
  }
  dependencies.writeStdout('WABP frozen identity evidence written securely\n');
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
  runExportCli(process.argv.slice(2)).catch(() => {
    process.stderr.write('WABP frozen identity export failed\n');
    process.exitCode = 1;
  });
}
