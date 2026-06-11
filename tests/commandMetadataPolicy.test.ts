import { describe, expect, it } from 'vitest';
import { CommandRouter, commandKey } from '../src/router/commandRouter';
import { registerAccessCommands } from '../src/core/accessManager/commands';
import { registerGroupCommands } from '../src/core/groupManager/commands';
import { I18nService, registerLanguageCommands } from '../src/core/i18n';
import { registerOwnerCommands } from '../src/core/ownerManager/commands';
import { registerPermissionCommands } from '../src/core/permissionManager/commands';
import { registerPluginCommands } from '../src/core/pluginManager/commands';
import { registerSubownerCommands } from '../src/core/subownerManager/commands';

const HIGH_IMPACT_MUTATING_COMMANDS = [
  'gm:add-group',
  'gm:new-scope',
  'gm:attach',
  'gm:detach',
  'gm:mode',
  'gm:leave',
  'language:install',
  'language:enable',
  'language:disable',
  'language:set',
  'om:new-owner',
  'om:accept',
  'om:refuse',
  'om:block',
  'om:unblock',
  'om:revoke',
  'pm:grant',
  'pm:revoke',
  'plugin:enable',
  'plugin:disable',
  'plugin:config',
  'so:revoke'
];

describe('command metadata policy', () => {
  it('marks high-impact mutating commands dangerous', () => {
    const commands = coreCommandMetadata();

    for (const key of HIGH_IMPACT_MUTATING_COMMANDS) {
      expect(commands.get(key)?.dangerous, key).toBe(true);
    }
  });

  it('requires audit actions for dangerous commands', () => {
    const commands = coreCommandMetadata();

    for (const [key, metadata] of commands) {
      if (metadata.dangerous) {
        expect(metadata.auditAction, key).toBeTruthy();
      }
    }
  });
});

function coreCommandMetadata() {
  const router = new CommandRouter();
  const i18n = new I18nService();

  registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
  registerSubownerCommands(router, {} as never);
  registerAccessCommands(router, {} as never);
  registerPermissionCommands(router, {} as never);
  registerGroupCommands(router, {} as never);
  registerPluginCommands(router, {} as never, {} as never);
  registerLanguageCommands(router, i18n);

  return new Map(router.listCommands().map((command) => [
    commandKey(command.namespace, command.subcommand),
    command.metadata
  ]));
}
