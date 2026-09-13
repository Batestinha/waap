import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const sourcePath = path.resolve('ops/historical/gallery-workspace-cutover/cutoverLegacyPiwigoGallery.ts');
const installerPath = path.resolve('ops/historical/gallery-workspace-cutover/installWorkspaceConnectorForGalleryCutover.ts');
const composePath = path.resolve('ops/historical/gallery-workspace-cutover/docker-compose.gallery-cutover.yml');

describe('legacy Piwigo Gallery cutover operator', () => {
  it('requires stopped runtimes and an exact plan before destructive changes', async () => {
    const source = await readFile(sourcePath, 'utf8');
    expect(source).toContain("'plan-activate'");
    expect(source).toContain("'apply-rollback'");
    expect(source).toContain('Legacy Gallery cutover plan changed after approval');
    expect(source).toContain('Stop account runtimes and workers before Gallery cutover');
    expect(source).toContain('OR: [{ runtimeBindingId }, { whatsAppAccountId: accountId }]');
    expect(source).toContain("SET status = 'cancelled'");
    expect(source).toContain("data: { status: FlowSessionStatus.CANCELLED }");
    expect(source).toContain("batch.status = 'cancelled' AND file.cleanup_pending = 1");
  });

  it('moves only enabled legacy scopes to the neutral connector capability', async () => {
    const source = await readFile(sourcePath, 'utf8');
    expect(source).toContain("const TARGET_CAPABILITY = 'gallery.media.upload.v1'");
    expect(source).toContain('allowedCapabilities: [...new Set');
    expect(source).toContain('pluginId: PIWIGO_GALLERY_PLUGIN_ID');
    expect(source).toContain('data: { enabled: false }');
    expect(source).not.toMatch(/pluginInstallation\.delete/iu);
  });

  it('records exact target pre-state and verifies activation and rollback', async () => {
    const source = await readFile(sourcePath, 'utf8');
    expect(source).toContain('targetScopeSnapshots');
    expect(source).toContain('assertActivatedState');
    expect(source).toContain('assertRolledBackState');
    expect(source).toContain('the reviewed rollback window has closed');
    expect(source).toContain('workspaceConnectorManifest.version');
  });

  it('uses a standalone minimal image-backed Compose boundary', async () => {
    const compose = await readFile(composePath, 'utf8');
    expect(compose).toContain('WABP_APPLICATION_IMAGE is required');
    expect(compose).toContain('plugin-databases:/app/data/plugin-databases');
    expect(compose).toContain('media-storage:/app/data/media-storage');
    expect(compose).toContain('plugin-installations:/app/data/plugin-installations');
    expect(compose).toContain('@postgres:5432/wa_bot?schema=public');
    expect(compose).not.toContain('WABP_POSTGRES_NETWORK_ALIAS');
    expect(compose).toContain('networks: [wabp-runtime, wabp-integration]');
    expect(compose).not.toContain('PIWIGO_WABP_CONFIG');
    expect(compose).not.toContain('REDIS_URL');
  });

  it('installs the exact official connector through a digest-bound lifecycle operation', async () => {
    const installer = await readFile(installerPath, 'utf8');
    expect(installer).toContain("modeSchema = z.enum(['plan', 'apply', 'check'])");
    expect(installer).toContain('Workspace connector installation plan changed after approval');
    expect(installer).toContain('manager.install(WORKSPACE_CONNECTOR_PLUGIN_ID, targetVersion)');
    expect(installer).toContain("plan.existingInstallation?.version === targetVersion");
    expect(installer).toContain('activationModule.createPluginRuntimeActivationRequester');
    expect(installer).toContain("import('../platform/pluginRuntime/manager/pluginManager')");
    expect(installer).toContain("selection.plugin.trust !== 'official'");
    expect(installer).toContain("installation.trustLevel !== 'VERIFIED'");
    expect(installer).toContain('Stop account runtimes and workers before installing the cutover prerequisite');
  });
});
