#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  canonicalJson,
  IdentityLedgerImportExpectationsV1Schema,
  IdentityMigrationLedgerV2Schema,
  Sha256Schema
} from '@topomare/contracts';
import {
  preflightNewPrivateArtifactDestination,
  readCaptureEpochManifest,
  readPrivateCanonicalArtifact,
  writeNewPrivateArtifact
} from '@topomare/migration-tools';
import { z } from 'zod';
import {
  runFederatedSubjectLinkImport,
  verifyIdentityLedgerArtifact
} from './federated-subject-link-importer.js';

const MAX_LEDGER_BYTES = 256 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_EXPECTATIONS_BYTES = 1024 * 1024;
const MAX_DATABASE_URL_BYTES = 16 * 1024;

const cliOptionsSchema = z.object({
  mode: z.enum(['dry-run', 'apply']),
  captureEpochManifestPath: z.string().min(1),
  ledgerPath: z.string().min(1),
  signaturePath: z.string().min(1),
  publicKeyPath: z.string().min(1),
  expectationsPath: z.string().min(1),
  databaseUrlFile: z.string().min(1),
  expectedPlanSha256: Sha256Schema.optional(),
  reportPath: z.string().min(1)
}).strict().superRefine((value, context) => {
  if (value.mode === 'dry-run' && value.expectedPlanSha256 !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expectedPlanSha256'],
      message: '--expected-plan-sha256 is forbidden with --dry-run'
    });
  }
  if (value.mode === 'apply' && value.expectedPlanSha256 === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expectedPlanSha256'],
      message: '--expected-plan-sha256 is required with --apply'
    });
  }
});

type CliOptions = z.infer<typeof cliOptionsSchema>;

const valueFlags = {
  '--capture-epoch-manifest': 'captureEpochManifestPath',
  '--ledger': 'ledgerPath',
  '--signature': 'signaturePath',
  '--public-key': 'publicKeyPath',
  '--expectations': 'expectationsPath',
  '--database-url-file': 'databaseUrlFile',
  '--expected-plan-sha256': 'expectedPlanSha256',
  '--report': 'reportPath'
} as const;

export function parseCliArguments(argv: readonly string[]): CliOptions {
  const values: Partial<Record<keyof Omit<CliOptions, 'mode'>, string>> & {
    mode?: 'dry-run' | 'apply';
  } = {};

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--dry-run' || flag === '--apply') {
      const mode = flag === '--dry-run' ? 'dry-run' : 'apply';
      if (values.mode !== undefined) {
        throw new Error('Supply exactly one of --dry-run or --apply.');
      }
      values.mode = mode;
      continue;
    }
    const field = valueFlags[flag as keyof typeof valueFlags];
    if (!field) {
      throw new Error(`Unknown identity-cutover option: ${flag ?? '<missing>'}.`);
    }
    if (values[field] !== undefined) {
      throw new Error(`Identity-cutover option ${flag} may be supplied only once.`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Identity-cutover option ${flag} requires a value.`);
    }
    values[field] = value;
    index += 1;
  }

  return cliOptionsSchema.parse(values);
}

interface ImportCliDependencies {
  createDb(databaseUrl: string): PrismaClient;
  writeStdout(message: string): void;
}

const defaultDependencies: ImportCliDependencies = {
  createDb: (databaseUrl) => new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
  writeStdout: (message) => process.stdout.write(message)
};

export async function runImportCli(
  argv: readonly string[],
  dependencies: ImportCliDependencies = defaultDependencies
): Promise<void> {
  const options = parseCliArguments(argv);
  const captureEpoch = await readCaptureEpochManifest(options.captureEpochManifestPath);
  const [ledgerArtifact, signatureArtifact, publicKeyArtifact, expectationsArtifact] =
    await Promise.all([
      readPrivateCanonicalArtifact({ path: options.ledgerPath, maximumBytes: MAX_LEDGER_BYTES }),
      readPrivateCanonicalArtifact({
        path: options.signaturePath,
        maximumBytes: MAX_SIGNATURE_BYTES
      }),
      readPrivateCanonicalArtifact({ path: options.publicKeyPath, maximumBytes: MAX_KEY_BYTES }),
      readPrivateCanonicalArtifact({
        path: options.expectationsPath,
        maximumBytes: MAX_EXPECTATIONS_BYTES
      })
    ]);
  const ledgerInput = parseCanonicalJson(
    ledgerArtifact.canonicalPayload,
    IdentityMigrationLedgerV2Schema
  );
  const signatureInput = parseCanonicalJson(signatureArtifact.canonicalPayload, z.unknown());
  const expectationsInput = parseCanonicalJson(
    expectationsArtifact.canonicalPayload,
    IdentityLedgerImportExpectationsV1Schema
  );
  const artifactInput = {
    ledgerInput,
    signatureInput,
    publicKey: publicKeyArtifact.canonicalPayload,
    expectationsInput,
    captureEpochManifestSha256: captureEpoch.sha256
  };
  verifyIdentityLedgerArtifact(artifactInput);

  await preflightNewPrivateArtifactDestination(options.reportPath);
  const databaseUrl = parseDatabaseUrl((await readPrivateCanonicalArtifact({
    path: options.databaseUrlFile,
    maximumBytes: MAX_DATABASE_URL_BYTES
  })).canonicalPayload);
  const db = dependencies.createDb(databaseUrl);
  try {
    const report = await runFederatedSubjectLinkImport({
      db,
      artifactInput,
      mode: options.mode,
      ...(options.expectedPlanSha256 === undefined
        ? {}
        : { expectedPlanSha256: options.expectedPlanSha256 })
    });
    const payload = canonicalJson(report);
    await writeNewPrivateArtifact({
      path: options.reportPath,
      canonicalPayload: payload,
      expectedSha256: createHash('sha256').update(payload, 'utf8').digest('hex')
    });
  } finally {
    await db.$disconnect();
  }
  dependencies.writeStdout('WABP identity-cutover report written securely\n');
}

function parseCanonicalJson<Schema extends z.ZodTypeAny>(
  payload: string,
  schema: Schema
): z.infer<Schema> {
  let input: unknown;
  try {
    input = JSON.parse(payload) as unknown;
  } catch {
    throw new Error('A reviewed identity-cutover artifact is invalid.');
  }
  const value = schema.parse(input);
  if (canonicalJson(value) !== payload) {
    throw new Error('A reviewed identity-cutover artifact is not canonical JSON.');
  }
  return value;
}

function parseDatabaseUrl(payload: string): string {
  const value = payload.trim();
  if (value.length === 0 || value.includes('\n') || value.includes('\r')) {
    throw new Error('The private cutover database URL is invalid.');
  }
  const parsed = new URL(value);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('The private cutover database URL must use PostgreSQL.');
  }
  return value;
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  runImportCli(process.argv.slice(2)).catch(() => {
    process.stderr.write('WABP identity-cutover import failed\n');
    process.exitCode = 1;
  });
}
