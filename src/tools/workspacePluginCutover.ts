import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { prisma } from '../platform/db/prisma';
import { PluginPackageSourceService } from '../platform/pluginRuntime/manager/pluginPackageSource';
import { activateWorkspaceSplit, rollbackWorkspaceSplit, type StandaloneGalleryTarget } from '../platform/pluginRuntime/manager/workspaceSplitRelease';
import { managerId } from '../platform/pluginRuntime/manager/workspacePluginCutover';

const absolute = z.string().min(1).refine(file => path.isAbsolute(file), 'Expected an absolute path');
const releaseSchema = z.object({
  installDir: absolute,
  packages: z.array(z.object({ uri: z.string().min(1), checksumSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(4).max(5),
  accounts: z.array(z.object({ accountId: z.string().min(1), mediaRoot: absolute, pluginDatabaseDir: absolute,
    archiveScopeIds: z.array(z.string().min(1)),
    standaloneEndpoint: z.object({ baseUrl: z.string().url(), issuer: z.string().url(), audience: z.string().min(1),
      clientId: z.string().min(1), clientSecretFile: absolute, installationId: z.string().min(1) }).strict().optional()
  }).strict()).min(1)
}).strict();

export async function runCutover(action: string, argument: string) {
  if (action === 'rollback') { await rollbackWorkspaceSplit(prisma, argument); return { rolledBack: argument }; }
  if (action !== 'activate') throw new Error('Use activate RELEASE.json or rollback RECEIPT_ID.');
  const release = releaseSchema.parse(JSON.parse(await readFile(argument, 'utf8')));
  const source = new PluginPackageSourceService({ installDir: release.installDir, requireChecksum: true,
    policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const packages = [];
  for (const spec of release.packages) packages.push(await source.prepare({ source: { kind: 'archive', ...spec }, trustLevel: 'VERIFIED' }));
  const manager = packages.find(p => p.packageManifest.pluginId === managerId);
  if (!manager) throw new Error('Missing Integration Manager archive.');
  const receiptId = await activateWorkspaceSplit(prisma, release.accounts, packages, {
    async verifyEndpoint(account): Promise<StandaloneGalleryTarget> {
      const endpoint = release.accounts.find(a => a.accountId === account.accountId)?.standaloneEndpoint;
      if (!endpoint) throw new Error('An active standalone Piwigo installation requires a verified Workspace endpoint.');
      // These files belong to the manager archive already verified and loaded by the activation preflight.
      const { WorkspaceConnectorClient } = require(path.join(manager.packageDir, 'dist/client.js'));
      const { workspaceConnectorConnection } = require(path.join(manager.packageDir, 'dist/config.js'));
      const { assertV2CatalogDigest } = require(path.join(manager.packageDir, 'dist/commands.js'));
      const connection = workspaceConnectorConnection({ WORKSPACE_CONNECTOR_BASE_URL: endpoint.baseUrl,
        WORKSPACE_CONNECTOR_OIDC_ISSUER: endpoint.issuer, WORKSPACE_CONNECTOR_OIDC_AUDIENCE: endpoint.audience,
        WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: endpoint.clientId, WORKSPACE_CONNECTOR_INSTALLATION_ID: endpoint.installationId,
        workspaceConnectorOidcClientSecret: (await readFile(endpoint.clientSecretFile, 'utf8')).trim() });
      if (!connection) throw new Error('Incomplete Workspace connection for standalone Piwigo.');
      const client = new WorkspaceConnectorClient(connection);
      const catalog = await client.catalogV2();
      assertV2CatalogDigest(catalog);
      if (!catalog.aliases.some((a: {namespace: string; capabilityId: string}) =>
        a.namespace === 'gallery' && a.capabilityId === 'gallery.media.upload.v1')) throw new Error('Workspace does not offer /gallery.');
      // Integration Manager after 1.8.0 names this method neutrally (IM #26); older packages keep the old name.
      return await (client.standaloneCutoverSettings ?? client.standaloneGallerySettings).call(client);
    }
  });
  return { receiptId };
}

if (require.main === module) {
  const [action, argument] = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (!action || !argument) throw new Error('Use activate RELEASE.json or rollback RECEIPT_ID.');
    return runCutover(action, argument);
  }).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error instanceof Error ? error.message : 'Workspace cutover failed');
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
