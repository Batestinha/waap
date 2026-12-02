import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { prisma } from '../platform/db/prisma';
import { PluginPackageSourceService } from '../platform/pluginRuntime/manager/pluginPackageSource';
import { activatePluginReid, reviewPluginReid, rollbackPluginReid } from '../platform/pluginRuntime/manager/pluginReidRelease';

const location = z.string().min(1).refine(p => path.isAbsolute(p), 'Path must be absolute');
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const releaseFile = z.object({
  accounts: z.array(z.object({ accountId: z.string().min(1), databaseRoot: location }).strict()).min(1),
  packages: z.array(z.object({ uri: z.string().min(1), checksumSha256: checksum }).strict()).min(5),
  reviewSha256: checksum.optional(), installDir: location
}).strict();

export async function runPluginReidCutover(operation: string, argument: string) {
  if (operation === 'rollback') {
    await rollbackPluginReid(prisma, argument);
    return { rolledBack: argument };
  }
  const input = releaseFile.parse(JSON.parse(await readFile(argument, 'utf8')));
  const source = new PluginPackageSourceService({ installDir: input.installDir, requireChecksum: true,
    policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const prepared = [];
  for (const spec of input.packages) prepared.push(await source.prepare({ source: { kind: 'archive', ...spec }, trustLevel: 'VERIFIED' }));
  if (operation === 'review') return reviewPluginReid(prisma, input.accounts, prepared.map(p => p.packageManifest.pluginId));
  if (operation !== 'activate' || !input.reviewSha256) throw new Error('Activation requires the reviewed state digest.');
  return { receiptId: await activatePluginReid(prisma, input.accounts, prepared, input.reviewSha256) };
}

if (require.main === module) {
  const [operation, argument] = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (!operation || !argument) throw new Error('Use review RELEASE.json, activate RELEASE.json, or rollback RECEIPT_ID.');
    return runPluginReidCutover(operation, argument);
  }).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error instanceof Error ? error.message : 'Plugin rename cutover failed.');
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
