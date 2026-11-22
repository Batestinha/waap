import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { prisma } from '../platform/db/prisma';
import { PluginPackageSourceService } from '../platform/pluginRuntime/manager/pluginPackageSource';
import { activateCommunityAdmin, reviewCommunityAdmin, rollbackCommunityAdmin } from '../platform/pluginRuntime/manager/communityAdminRelease';

const location = z.string().min(1).refine(p => path.isAbsolute(p), 'Path must be absolute');
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const releaseFile = z.object({
  accounts: z.array(z.object({ accountId: z.string().min(1), databaseRoot: location }).strict()).min(1),
  packages: z.array(z.object({ uri: z.string().min(1), checksumSha256: checksum }).strict()).min(1).max(2).optional(),
  reviewSha256: checksum.optional(), installDir: location.optional()
}).strict();

export async function runCommunityAdminCutover(operation: string, argument: string) {
  if (operation === 'rollback') {
    await rollbackCommunityAdmin(prisma,argument);
    return { rolledBack: argument };
  }
  const input = releaseFile.parse(JSON.parse(await readFile(argument,'utf8')));
  if (operation === 'review') return reviewCommunityAdmin(prisma,input.accounts);
  if (operation !== 'activate' || !input.packages || !input.installDir || !input.reviewSha256) {
    throw new Error('Activation requires the reviewed state digest, archive checksums and installation directory.');
  }
  const source = new PluginPackageSourceService({ installDir: input.installDir, requireChecksum: true,
    policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const prepared = [];
  for (const spec of input.packages) prepared.push(await source.prepare({ source: { kind: 'archive', ...spec }, trustLevel: 'VERIFIED' }));
  return { receiptId: await activateCommunityAdmin(prisma,input.accounts,prepared,input.reviewSha256) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const operation = args.length === 1 ? 'review' : args[0];
  const argument = args.length === 1 ? args[0] : args[1];
  Promise.resolve().then(() => {
    if (!operation || !argument) throw new Error('Use review RELEASE.json, activate RELEASE.json, or rollback RECEIPT_ID.');
    return runCommunityAdminCutover(operation,argument);
  }).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error instanceof Error ? error.message : 'Community administration cutover failed.');
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}

