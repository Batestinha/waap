#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  preflightNewPrivateArtifactDestination,
  readPrivateCanonicalArtifact,
  writeNewPrivateArtifacts
} from '@topomare/migration-tools';
import { z } from 'zod';
import {
  applyGallerySubjectCutover,
  createLiveGallerySubjectCutoverDependencies,
  preflightGallerySubjectCutover,
  readGallerySubjectCutoverMigration,
  type GallerySubjectCutoverArtifacts
} from './gallery-subject-cutover.js';

const MAX_URL_BYTES = 16 * 1024;
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const migrationPath = fileURLToPath(new URL(
  '../../../src/plugins/official/piwigo-gallery/migrations/gallery/011_topomare_subject_cutover.sql',
  import.meta.url
));

const cliSchema = z.object({
  mode: z.enum(['dry-run', 'apply']),
  captureEpochManifestPath: z.string().min(1),
  postgresReceiptPath: z.string().min(1),
  galleryReceiptPath: z.string().min(1),
  databaseUrlFile: z.string().min(1),
  redisUrlFile: z.string().min(1),
  galleryRoot: z.string().min(1),
  reportPath: z.string().min(1),
  expectedPlanSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  appliedAt: z.string().datetime({ offset: false, precision: 3 }).optional()
}).strict().superRefine((value, ctx) => {
  if (value.mode === 'apply' && (!value.expectedPlanSha256 || !value.appliedAt)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Apply requires a reviewed plan digest and an explicit canonical apply timestamp.'
    });
  }
  if (value.mode === 'dry-run' && (value.expectedPlanSha256 || value.appliedAt)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Dry-run does not accept apply-only arguments.'
    });
  }
});

type CliOptions = z.infer<typeof cliSchema>;
type ValueField = Exclude<keyof CliOptions, 'mode'>;

const valueFlags: Record<string, ValueField> = {
  '--capture-epoch-manifest': 'captureEpochManifestPath',
  '--postgres-receipt': 'postgresReceiptPath',
  '--gallery-receipt': 'galleryReceiptPath',
  '--database-url-file': 'databaseUrlFile',
  '--redis-url-file': 'redisUrlFile',
  '--gallery-root': 'galleryRoot',
  '--report': 'reportPath',
  '--expected-plan-sha256': 'expectedPlanSha256',
  '--applied-at': 'appliedAt'
};

export function parseGallerySubjectCutoverCliArguments(argv: readonly string[]): CliOptions {
  const values: Partial<CliOptions> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--dry-run' || flag === '--apply') {
      if (values.mode !== undefined) throw new Error('Invalid Gallery subject-cutover invocation.');
      values.mode = flag === '--dry-run' ? 'dry-run' : 'apply';
      continue;
    }
    const field = flag ? valueFlags[flag] : undefined;
    if (!field || values[field] !== undefined) {
      throw new Error('Invalid Gallery subject-cutover invocation.');
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error('Invalid Gallery subject-cutover invocation.');
    }
    Object.assign(values, { [field]: value });
    index += 1;
  }
  return cliSchema.parse(values);
}

interface CutoverCliDependencies {
  createDb(databaseUrl: string): PrismaClient;
  writeStdout(message: string): void;
}

const defaultDependencies: CutoverCliDependencies = {
  createDb: (databaseUrl) => new PrismaClient({ datasources: { db: { url: databaseUrl } } }),
  writeStdout: (message) => process.stdout.write(message)
};

export async function runGallerySubjectCutoverCli(
  argv: readonly string[],
  dependencies: CutoverCliDependencies = defaultDependencies
): Promise<void> {
  const options = parseGallerySubjectCutoverCliArguments(argv);
  await preflightNewPrivateArtifactDestination(options.reportPath);
  const [manifest, postgresReceipt, galleryReceipt, databaseUrlArtifact, redisUrlArtifact, migrationSql] =
    await Promise.all([
      readPrivateCanonicalArtifact({
        path: options.captureEpochManifestPath,
        maximumBytes: MAX_ARTIFACT_BYTES
      }),
      readPrivateCanonicalArtifact({ path: options.postgresReceiptPath, maximumBytes: MAX_ARTIFACT_BYTES }),
      readPrivateCanonicalArtifact({ path: options.galleryReceiptPath, maximumBytes: MAX_ARTIFACT_BYTES }),
      readPrivateCanonicalArtifact({ path: options.databaseUrlFile, maximumBytes: MAX_URL_BYTES }),
      readPrivateCanonicalArtifact({ path: options.redisUrlFile, maximumBytes: MAX_URL_BYTES }),
      readGallerySubjectCutoverMigration(migrationPath)
    ]);
  const databaseUrl = privateUrl(databaseUrlArtifact.canonicalPayload, ['postgres:', 'postgresql:']);
  const redisUrl = privateUrl(redisUrlArtifact.canonicalPayload, ['redis:', 'rediss:']);
  const artifacts: GallerySubjectCutoverArtifacts = {
    captureEpochManifestCanonicalPayload: manifest.canonicalPayload,
    postgresReceiptCanonicalPayload: postgresReceipt.canonicalPayload,
    galleryReceiptCanonicalPayload: galleryReceipt.canonicalPayload
  };
  const db = dependencies.createDb(databaseUrl);
  try {
    const cutoverDependencies = await createLiveGallerySubjectCutoverDependencies({
      db,
      redisUrl,
      galleryRoot: options.galleryRoot,
      artifacts,
      migrationSql
    });
    const result = options.mode === 'dry-run'
      ? await preflightGallerySubjectCutover({ artifacts, migrationSql, dependencies: cutoverDependencies })
      : await applyGallerySubjectCutover({
          artifacts,
          migrationSql,
          expectedPlanSha256: options.expectedPlanSha256!,
          appliedAt: options.appliedAt!,
          dependencies: cutoverDependencies
        });
    await writeNewPrivateArtifacts([{
      path: options.reportPath,
      canonicalPayload: result.canonicalPayload,
      expectedSha256: sha256(result.canonicalPayload)
    }]);
  } finally {
    await db.$disconnect();
  }
  dependencies.writeStdout(
    options.mode === 'dry-run'
      ? 'WABP Gallery subject-cutover preflight report written securely\n'
      : 'WABP Gallery subject-cutover apply report written securely\n'
  );
}

function privateUrl(payload: string, protocols: readonly string[]): string {
  const value = payload.trim();
  if (!value || value.includes('\n') || value.includes('\r')) {
    throw new Error('A private service URL is invalid.');
  }
  const url = new URL(value);
  if (!protocols.includes(url.protocol)) {
    throw new Error('A private service URL uses an unsupported protocol.');
  }
  return value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  runGallerySubjectCutoverCli(process.argv.slice(2)).catch(() => {
    process.stderr.write('WABP Gallery subject cutover failed\n');
    process.exitCode = 1;
  });
}
