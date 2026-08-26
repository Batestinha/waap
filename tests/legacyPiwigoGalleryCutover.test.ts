import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const sourcePath = path.resolve('src/tools/cutoverLegacyPiwigoGallery.ts');

describe('legacy Piwigo Gallery cutover operator', () => {
  it('requires stopped runtimes and an exact plan before destructive changes', async () => {
    const source = await readFile(sourcePath, 'utf8');
    expect(source).toContain("!['plan', 'apply', 'check'].includes");
    expect(source).toContain('Legacy Gallery cutover plan changed after approval');
    expect(source).toContain('Stop account runtimes and workers before Gallery cutover');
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
    expect(source).not.toMatch(/deleteMany|pluginInstallation\.delete/iu);
  });
});
