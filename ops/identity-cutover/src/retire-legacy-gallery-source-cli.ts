#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  preflightNewPrivateArtifactDestination,
  readPrivateCanonicalArtifact,
  writeNewPrivateArtifacts
} from '@topomare/migration-tools';
import { z } from 'zod';
import { retireLegacyGallerySource } from './retire-legacy-gallery-source.js';

const MAX_URL_BYTES = 16 * 1024;

const optionsSchema = z.object({
  mode: z.enum(['dry-run', 'apply']),
  databaseUrlFile: z.string().min(1),
  galleryRoot: z.string().min(1),
  reportPath: z.string().min(1),
  expectedPlanSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional()
}).strict().superRefine((value, context) => {
  if ((value.mode === 'apply') !== Boolean(value.expectedPlanSha256)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Apply requires one reviewed plan digest and dry-run forbids it.'
    });
  }
});

type CliOptions = z.infer<typeof optionsSchema>;
type ValueField = Exclude<keyof CliOptions, 'mode'>;
const valueFlags: Record<string, ValueField> = {
  '--database-url-file': 'databaseUrlFile',
  '--gallery-root': 'galleryRoot',
  '--report': 'reportPath',
  '--expected-plan-sha256': 'expectedPlanSha256'
};

export function parseLegacyGallerySourceRetirementArguments(argv: readonly string[]): CliOptions {
  const values: Partial<CliOptions> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--dry-run' || flag === '--apply') {
      if (values.mode) throw new Error('Invalid legacy Gallery source retirement invocation.');
      values.mode = flag === '--dry-run' ? 'dry-run' : 'apply';
      continue;
    }
    const field = flag ? valueFlags[flag] : undefined;
    const value = argv[index + 1];
    if (!field || values[field] !== undefined || !value || value.startsWith('--')) {
      throw new Error('Invalid legacy Gallery source retirement invocation.');
    }
    Object.assign(values, { [field]: value });
    index += 1;
  }
  return optionsSchema.parse(values);
}

export async function runLegacyGallerySourceRetirementCli(argv: readonly string[]): Promise<void> {
  const options = parseLegacyGallerySourceRetirementArguments(argv);
  await preflightNewPrivateArtifactDestination(options.reportPath);
  const databaseUrl = (await readPrivateCanonicalArtifact({
    path: options.databaseUrlFile,
    maximumBytes: MAX_URL_BYTES
  })).canonicalPayload.trim();
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.password ||
      url.search || url.hash || databaseUrl.includes('\n') || databaseUrl.includes('\r')) {
    throw new Error('The private WABP database URL is invalid.');
  }
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const result = await retireLegacyGallerySource({
      db,
      galleryRoot: options.galleryRoot,
      mode: options.mode,
      expectedPlanSha256: options.expectedPlanSha256
    });
    await writeNewPrivateArtifacts([{
      path: options.reportPath,
      canonicalPayload: result.canonicalPayload,
      expectedSha256: createHash('sha256').update(result.canonicalPayload).digest('hex')
    }]);
  } finally {
    await db.$disconnect();
  }
  process.stdout.write(options.mode === 'dry-run'
    ? 'WABP legacy Gallery source retirement plan written securely\n'
    : 'WABP legacy Gallery source retirement receipt written securely\n');
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  runLegacyGallerySourceRetirementCli(process.argv.slice(2)).catch(() => {
    process.stderr.write('WABP legacy Gallery source retirement failed\n');
    process.exitCode = 1;
  });
}
