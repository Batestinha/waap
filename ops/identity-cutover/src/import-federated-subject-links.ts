import { chmod, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { Sha256Schema } from '@topomare/contracts';
import { z } from 'zod';
import {
  runFederatedSubjectLinkImport,
  verifyIdentityLedgerArtifact
} from './federated-subject-link-importer.js';

const cliOptionsSchema = z.object({
  mode: z.enum(['dry-run', 'apply']),
  ledgerPath: z.string().min(1),
  signaturePath: z.string().min(1),
  publicKeyPath: z.string().min(1),
  expectedKeyId: z.string().min(1).max(255),
  expectedIssuer: z.string().url(),
  expectedWabpSourceDigest: Sha256Schema,
  reportPath: z.string().min(1)
}).strict();

type CliOptions = z.infer<typeof cliOptionsSchema>;

const valueFlags = {
  '--ledger': 'ledgerPath',
  '--signature': 'signaturePath',
  '--public-key': 'publicKeyPath',
  '--expected-key-id': 'expectedKeyId',
  '--expected-issuer': 'expectedIssuer',
  '--expected-wabp-source-digest': 'expectedWabpSourceDigest',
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

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

async function main(): Promise<void> {
  const options = parseCliArguments(process.argv.slice(2));
  z.string().min(1, 'DATABASE_URL is required in the environment.').parse(process.env.DATABASE_URL);

  const [ledgerInput, signatureInput, publicKey] = await Promise.all([
    readJson(options.ledgerPath),
    readJson(options.signaturePath),
    readFile(options.publicKeyPath, 'utf8')
  ]);
  const artifact = verifyIdentityLedgerArtifact({
    ledgerInput,
    signatureInput,
    publicKey,
    expectations: {
      expectedIssuer: options.expectedIssuer,
      expectedKeyId: options.expectedKeyId,
      expectedWabpSourceDigest: options.expectedWabpSourceDigest
    }
  });

  const db = new PrismaClient();
  try {
    const report = await runFederatedSubjectLinkImport({
      db,
      artifact,
      mode: options.mode
    });
    await writeFile(options.reportPath, `${JSON.stringify(report, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    });
    await chmod(options.reportPath, 0o600);
    process.stdout.write(
      `WABP federated-subject ${options.mode} completed; plan ${report.planSha256}, report ${options.reportPath}.\n`
    );
  } finally {
    await db.$disconnect();
  }
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`WABP federated-subject import failed: ${message}\n`);
    process.exitCode = 1;
  });
}
