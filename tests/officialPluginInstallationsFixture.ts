import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { PreparedPluginPackage } from '../src/platform/pluginRuntime/manager/pluginPackageSource';

/** Packages fetched and signature-verified before offline tests; never changes application state. */
export function officialPluginInstallation(pluginId: string) {
  const packages = JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/installed-packages.json'), 'utf8')) as PreparedPluginPackage[];
  const prepared = packages.find(candidate => candidate.packageManifest.pluginId === pluginId);
  assert.ok(prepared, `Run npm run test:fixtures to prepare ${pluginId}`);
  assert.equal(prepared.trustLevel, 'OFFICIAL');
  assert.equal(prepared.sourceKind, 'SIGNED_BUNDLE');
  return {
    pluginId, version: prepared.packageManifest.version, status: 'INSTALLED' as const,
    installedPath: prepared.packageDir, trustLevel: 'OFFICIAL' as const, sourceKind: 'SIGNED_BUNDLE' as const,
    sourceUri: prepared.sourceUri, checksumSha256: prepared.checksumSha256,
    packageManifestJson: JSON.parse(JSON.stringify(prepared.packageManifest)),
    signatureJson: JSON.parse(JSON.stringify(prepared.signature)), signerKeyId: prepared.signerKeyId ?? null,
    installedAt: new Date('2026-09-13T00:00:00.000Z')
  };
}
