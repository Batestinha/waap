import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { prisma } from '../platform/db/prisma';
import { conversationContract } from '../../packages/plugin-sdk/src/conversation';
import { workflowCallerContract } from '../platform/pluginRuntime/hostContracts';
import {
  adoptPluginRelease, capturePluginAdoptionSnapshot, pluginAdoptionPlanSchema,
  preparePluginAdoption, rollbackPluginRelease, type PluginAdoptionPlan
} from '../platform/pluginRuntime/manager/pluginReleaseAdoption';
import { assertRegistryRelationshipsMatchPackage } from '../platform/pluginRuntime/manager/pluginPackageManifest';
import { PluginPackageSourceService, verifyImmutablePluginDirectory } from '../platform/pluginRuntime/manager/pluginPackageSource';
import { pluginRegistryIndexSchema } from '../platform/pluginRuntime/manager/pluginRegistryIndex';

const id = 'official.nl-assistant';
const policy = { allowLocalDev: false, allowUnverifiedLoad: false };
const absolutePath = z.string().refine(isAbsolute, 'Use an absolute file path');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const inputSchema = z.object({
  indexPath: absolutePath,
  archivePath: absolutePath,
  installDir: absolutePath,
  version: z.string().min(1),
  previousSourceCommit: commit,
  sourceCommit: commit,
  coordinatedReleaseSha256: sha,
  recoveryReceiptSha256: sha
}).strict();

async function prepare(inputFile: string) {
  const {
    indexPath, archivePath, installDir, version, ...release
  } = inputSchema.parse(JSON.parse(await readFile(inputFile, 'utf8')));
  const index = pluginRegistryIndexSchema.parse(JSON.parse(await readFile(indexPath, 'utf8')));
  const entry = index.plugins.find(plugin => plugin.pluginId === id);
  const registryVersion = entry?.versions.find(candidate => candidate.version === version);
  if (entry?.trust !== 'official' || registryVersion?.source.kind !== 'archive' || !registryVersion.checksumSha256) {
    throw new Error('Expected the official AI Assistant archive from the WAAPS index');
  }

  const source = new PluginPackageSourceService({ installDir, policy, requireChecksum: true });
  const prepared = await source.prepare({
    source: { kind: 'archive', uri: archivePath, checksumSha256: registryVersion.checksumSha256 },
    registryVersion,
    trustLevel: 'VERIFIED'
  });
  const manifest = prepared.packageManifest;
  const contracts = new Set(manifest.hostContracts?.map(item => item.contract));
  if (manifest.pluginId !== id || manifest.version !== version ||
      !contracts.has(conversationContract) || !contracts.has(workflowCallerContract('assistant'))) {
    throw new Error('AI Assistant archive has the wrong identity or conversation contracts');
  }
  assertRegistryRelationshipsMatchPackage(registryVersion, manifest);

  const snapshot = await capturePluginAdoptionSnapshot(prisma, [id]);
  const current = snapshot.installations.find(row => row.pluginId === id && row.status === 'INSTALLED');
  if (current?.sourceKind !== 'BUNDLED') throw new Error('Expected an existing bundled AI Assistant installation');
  return preparePluginAdoption({
    ...release,
    snapshot,
    packages: [{ ...prepared, sourceUri: registryVersion.source.uri }],
    targetPluginIds: [id],
    policy
  });
}

async function verifyAssistantArtifact(plan: PluginAdoptionPlan) {
  const [change] = plan.changes;
  if (plan.changes.length !== 1 || change?.pluginId !== id || change.before.sourceKind !== 'BUNDLED' ||
      change.after.sourceKind !== 'ARCHIVE' || change.after.trustLevel !== 'VERIFIED' ||
      !change.after.installedPath || !change.after.checksumSha256) {
    throw new Error('Expected an in-place AI Assistant adoption with a verified archive');
  }
  await verifyImmutablePluginDirectory({
    packageDir: change.after.installedPath,
    pluginId: id,
    version: change.after.version,
    checksumSha256: change.after.checksumSha256
  });
}

async function main() {
  const [action, file, output] = process.argv.slice(2);
  const usage = 'Use prepare INPUT PLAN, activate INPUT PLAN, apply PLAN, or rollback PLAN';
  if (!file) throw new Error(usage);
  if ((action === 'prepare' || action === 'activate') && output) {
    const plan = await prepare(file);
    await writeFile(output, JSON.stringify(plan, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (action === 'activate') {
      console.log(JSON.stringify(await adoptPluginRelease(prisma, plan, verifyAssistantArtifact)));
    } else {
      console.log(JSON.stringify({ pluginId: id, prepared: true, sourceCommit: plan.sourceCommit }));
    }
    return;
  }
  const plan = pluginAdoptionPlanSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  if (action === 'apply') {
    console.log(JSON.stringify(await adoptPluginRelease(prisma, plan, verifyAssistantArtifact)));
  } else if (action === 'rollback') {
    console.log(JSON.stringify(await rollbackPluginRelease(prisma, plan, verifyAssistantArtifact)));
  } else {
    throw new Error(usage);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'AI Assistant adoption failed');
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
