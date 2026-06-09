import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_ACTIONS } from '../src/authz/permissions';
import { FEATURE_MANIFESTS } from '../src/features/featureRegistry';
import { validateFeatureManifest } from '../src/features/featureManifest';

describe('feature manifests', () => {
  it('declares valid feature IDs and commands', () => {
    for (const manifest of FEATURE_MANIFESTS) {
      expect(() => validateFeatureManifest(manifest)).not.toThrow();
      expect(manifest.commands.length).toBeGreaterThan(0);
    }
  });

  it('references known permissions', () => {
    const known = new Set<string>(DEFAULT_PERMISSION_ACTIONS);
    for (const manifest of FEATURE_MANIFESTS) {
      for (const permission of manifest.requiredPermissions) {
        expect(known.has(permission), `${manifest.featureId} references ${permission}`).toBe(true);
      }
    }
  });
});
