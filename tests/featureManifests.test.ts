import { describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSION_ACTIONS } from '../src/authz/permissions';
import { FEATURE_MANIFESTS } from '../src/features/featureRegistry';
import { validateFeatureManifest } from '../src/features/featureManifest';
import { registerAccessCommands } from '../src/features/accessManager/commands';
import { registerEventCommands } from '../src/features/events/commands';
import { registerFeatureCommands } from '../src/features/featureManager/commands';
import { registerGalleryCommands } from '../src/features/gallery/commands';
import { registerGroupCommands } from '../src/features/groupManager/commands';
import { registerModerationCommands } from '../src/features/moderation/commands';
import { registerOwnerCommands } from '../src/features/ownerManager/commands';
import { registerPermissionCommands } from '../src/features/permissionManager/commands';
import { registerPollCommands } from '../src/features/polls/commands';
import { registerSubownerCommands } from '../src/features/subownerManager/commands';
import { registerTagCommands } from '../src/features/tags/commands';
import { CommandRouter } from '../src/router/commandRouter';
import { registerHelpCommand } from '../src/router/help';
import { assertHelpCoverage } from '../src/router/helpCoverage';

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

  it('keeps feature manifests, registered commands, and help metadata in sync', () => {
    const router = new CommandRouter();

    registerHelpCommand(router);
    registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
    registerSubownerCommands(router, {} as never);
    registerAccessCommands(router, {} as never);
    registerPermissionCommands(router, {} as never);
    registerGroupCommands(router, {} as never);
    registerFeatureCommands(router, {} as never, {} as never);
    registerPollCommands(router, {} as never);
    registerEventCommands({
      router,
      events: {} as never,
      calendar: {} as never,
      permissions: {} as never,
      flowEngine: {} as never
    });
    registerGalleryCommands({
      router,
      gallery: {} as never,
      permissions: {} as never,
      config: {} as never
    });
    registerModerationCommands({
      router,
      moderation: {} as never,
      permissions: {} as never
    });
    registerTagCommands({
      router,
      tags: {} as never,
      permissions: {} as never
    });

    expect(() => assertHelpCoverage(router.listCommands(), FEATURE_MANIFESTS)).not.toThrow();
  });
});
