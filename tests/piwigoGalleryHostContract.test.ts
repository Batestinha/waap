import { build } from 'esbuild';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';

const root = path.resolve('src/platform/integrations/piwigoGalleryCallback/contracts');
const fixtures: string[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await rm(fixture, { recursive: true, force: true }); });

async function verifier() {
  // This production maintenance command is deliberately plain Node, without a TS runtime dependency.
  // @ts-expect-error Node maintenance script has no declaration file.
  return await import('../scripts/verify-vendored-contracts.mjs') as {
    verifyVendoredContract(directory: string): Promise<{ files: number; commit: string }>;
  };
}

it('reconstructs the pinned protocol and rejects patch conflicts and unexplained edits', async () => {
  const { verifyVendoredContract } = await verifier();
  await expect(verifyVendoredContract(root)).resolves.toMatchObject({ files: 3, commit: '91b105d4614cfc9260973d2ff56bf3fc5d1a2b9e' });
  const fixture = await mkdtemp(path.join(tmpdir(), 'wabs-protocol-'));
  fixtures.push(fixture);
  await cp(root, fixture, { recursive: true });
  const filename = path.join(fixture, 'uploadOnlyBoundary.ts');
  await writeFile(filename, (await readFile(filename, 'utf8')) + '\n// unexplained change\n');
  await expect(verifyVendoredContract(fixture)).rejects.toThrow('Vendor reconstruction mismatch');
  const provenancePath = path.join(fixture, 'provenance.json');
  const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
  provenance.files[0].importReplacements[0].from = 'absent upstream import';
  await writeFile(provenancePath, JSON.stringify(provenance));
  await expect(verifyVendoredContract(fixture)).rejects.toThrow('Import patch conflict');
});

it('builds host callback and release validation without optional plugin implementation', async () => {
  const result = await build({ entryPoints: ['src/platform/integrations/piwigoGalleryCallback/service.ts',
    'src/platform/integrations/topomareMfaWhatsapp/releaseReceipt.ts'], outdir: 'unused-fixture-output',
    platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false, metafile: true });
  expect(Object.keys(result.metafile!.inputs).some(filename => /src\/plugins\/official\//.test(filename))).toBe(false);
  expect(Object.keys(result.metafile!.inputs)).toContain('src/platform/integrations/piwigoGalleryCallback/contracts/upload-only-boundary.v1.json');
});
