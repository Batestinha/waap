import { describe, expect, it } from 'vitest';
import { CommandRouter, commandKey } from '../src/adminBot/router/commandRouter';
import { registerAccountCommands } from '../src/adminBot/commands/accountCommands';
import { registerAuditCommands } from '../src/platform/audit';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import { I18nService, registerLanguageCommands } from '../src/platform/i18n';
import { registerOpsCommands } from '../src/platform/operations';
import { registerOwnerCommands } from '../src/adminBot/commands/ownerCommands';
import { registerPermissionCommands } from '../src/adminBot/commands/permissionCommands';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { registerScopeCommands } from '../src/adminBot/commands/scopeCommands';
import { registerSubownerCommands } from '../src/adminBot/commands/subownerCommands';
import type { CommandMutation } from '../src/adminBot/router/commandMetadata';

const EXPECTED_MUTATING_COMMANDS = new Map<string, CommandMutation>([
  ['am:refresh', 'cache'],
  ['am:refresh-contacts', 'cache'],
  ['pm:roles', 'cache'],
  ['pm:matrix', 'cache'],
  ['pm:who-can', 'cache'],
  ['pm:why', 'cache'],
  ['pm:simulate', 'cache'],
  ['gm:discover', 'cache'],
  ['gm:health', 'cache'],

  ['om:new-owner', 'durable'],
  ['om:accept', 'durable'],
  ['om:refuse', 'durable'],
  ['om:block', 'durable'],
  ['om:unblock', 'durable'],
  ['om:revoke', 'durable'],
  ['so:revoke', 'durable'],
  ['pm:grant', 'durable'],
  ['pm:revoke', 'durable'],
  ['pm:allow', 'durable'],
  ['pm:deny', 'durable'],
  ['pm:clear-override', 'durable'],
  ['gm:add-group', 'durable'],
  ['gm:new-scope', 'durable'],
  ['gm:attach', 'durable'],
  ['gm:detach', 'durable'],
  ['gm:mode', 'durable'],
  ['gm:leave', 'durable'],
  ['gm:restore', 'durable'],
  ['gm:ignore', 'durable'],
  ['gm:unignore', 'durable'],
  ['gm:community-inherit', 'durable'],
  ['scope:delete', 'durable'],
  ['ops:outbox-retry', 'durable'],
  ['plugin:install', 'durable'],
  ['plugin:install-source', 'durable'],
  ['plugin:enable', 'durable'],
  ['plugin:update', 'durable'],
  ['plugin:disable', 'durable'],
  ['plugin:remove', 'durable'],
  ['plugin:removal-abandon', 'durable'],
  ['plugin:config', 'durable'],
  ['plugin:config-unset', 'durable'],
  ['plugin:config-reset', 'durable'],
  ['plugin:verify', 'durable'],
  ['plugin:trust', 'durable'],
  ['plugin:reload', 'durable'],
  ['language:install', 'durable'],
  ['language:enable', 'durable'],
  ['language:disable', 'durable'],
  ['language:uninstall', 'durable'],
  ['language:set', 'durable'],
  ['language:reload', 'cache']
]);

const DURABLE_NOT_DANGEROUS_BY_DESIGN = new Set<string>();

describe('command metadata policy', () => {
  it('keeps mutation classifications explicit and intentional', () => {
    const commands = coreCommandMetadata();
    const actualMutating = new Map(
      [...commands]
        .filter(([, metadata]) => metadata.mutation !== 'none')
        .map(([key, metadata]) => [key, metadata.mutation])
    );

    expect(actualMutating).toEqual(EXPECTED_MUTATING_COMMANDS);
  });

  it('requires audit and risk metadata for mutating commands', () => {
    const commands = coreCommandMetadata();

    for (const [key, metadata] of commands) {
      expect(metadata.mutation, key).toMatch(/^(none|cache|durable)$/);
      if (metadata.mutation !== 'none') {
        expect(metadata.auditAction, key).toBeTruthy();
      }
      if (metadata.dangerous) {
        expect(metadata.auditAction, key).toBeTruthy();
        expect(metadata.mutation, key).toBe('durable');
      }
      if (metadata.mutation === 'durable' && !DURABLE_NOT_DANGEROUS_BY_DESIGN.has(key)) {
        expect(metadata.dangerous, key).toBe(true);
      }
    }
  });

  it('keeps scope inspection commands read-only and centrally authorized', () => {
    const commands = coreCommandMetadata();

    for (const key of ['scope:list', 'scope:dump', 'scope:tree']) {
      expect(commands.get(key), key).toMatchObject({
        plane: 'bot_admin',
        invocation: 'private_only',
        requiredAccessPlane: 'bot_admin',
        permission: 'permission.inspect',
        auditAction: 'scope.inspect',
        mutation: 'none'
      });
      expect(commands.get(key)?.dangerous, key).toBeFalsy();
    }
  });

  it('keeps audit inspection commands read-only and centrally authorized', () => {
    const commands = coreCommandMetadata();

    for (const key of ['audit:recent', 'audit:search', 'audit:show']) {
      expect(commands.get(key), key).toMatchObject({
        plane: 'bot_admin',
        invocation: 'private_only',
        requiredAccessPlane: 'bot_admin',
        permission: 'audit.read',
        auditAction: 'audit.read',
        mutation: 'none'
      });
      expect(commands.get(key)?.dangerous, key).toBeFalsy();
    }
  });

  it('keeps ops inspection and retry commands intentional and centrally authorized', () => {
    const commands = coreCommandMetadata();

    for (const key of ['ops:outbox', 'ops:outbox-show']) {
      expect(commands.get(key), key).toMatchObject({
        plane: 'bot_admin',
        invocation: 'private_only',
        requiredAccessPlane: 'bot_admin',
        permission: 'ops.read',
        auditAction: 'ops.outbox.read',
        mutation: 'none'
      });
      expect(commands.get(key)?.dangerous, key).toBeFalsy();
    }

    expect(commands.get('ops:outbox-retry')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'ops.retry',
      auditAction: 'ops.outbox.retry',
      mutation: 'durable',
      dangerous: true
    });
  });

  it('keeps permission inspection commands read-only and centrally authorized', () => {
    const commands = coreCommandMetadata();

    for (const key of ['pm:assignments', 'pm:overrides', 'pm:effective']) {
      expect(commands.get(key), key).toMatchObject({
        plane: 'bot_admin',
        invocation: 'private_only',
        requiredAccessPlane: 'bot_admin',
        permission: 'permission.inspect',
        auditAction: 'permission.admin',
        mutation: 'none'
      });
      expect(commands.get(key)?.dangerous, key).toBeFalsy();
    }
  });

  it('keeps permission override mutation commands dangerous and centrally authorized', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('pm:allow')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'permission.grant',
      auditAction: 'permission.override.allowed',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('pm:deny')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'permission.grant',
      auditAction: 'permission.override.denied',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('pm:clear-override')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'permission.revoke',
      auditAction: 'permission.override.cleared',
      mutation: 'durable',
      dangerous: true
    });
  });

  it('keeps group inspection commands read-only and centrally authorized', () => {
    const commands = coreCommandMetadata();

    for (const key of ['gm:list', 'gm:status', 'gm:ignored']) {
      expect(commands.get(key), key).toMatchObject({
        plane: 'bot_admin',
        requiredAccessPlane: 'bot_admin',
        permission: 'permission.inspect',
        auditAction: 'group.admin',
        mutation: 'none'
      });
      expect(commands.get(key)?.dangerous, key).toBeFalsy();
    }
    expect(commands.get('gm:list')?.invocation).toBe('private_only');
    expect(commands.get('gm:status')?.invocation).toBe('either');
    expect(commands.get('gm:ignored')?.invocation).toBe('private_only');
  });

  it('keeps group recovery commands dangerous and centrally authorized', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('gm:restore')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'group.scope.manage',
      auditAction: 'group.restored',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('gm:ignore')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'either',
      requiredAccessPlane: 'bot_admin',
      permission: 'group.scope.manage',
      auditAction: 'group.ignored',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('gm:unignore')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'group.scope.manage',
      auditAction: 'group.unignored',
      mutation: 'durable',
      dangerous: true
    });
  });

  it('keeps plugin config reversal commands dangerous and centrally authorized', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('plugin:config-unset')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'plugin.configure',
      auditAction: 'plugin.config.unset',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:config-reset')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'plugin.configure',
      auditAction: 'plugin.config.reset',
      mutation: 'durable',
      dangerous: true
    });
  });

  it('declares explicit targets for migrated object-scoped commands', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('pm:grant')?.targets).toEqual([
      { kind: 'identity', mention: true, position: 0 },
      { kind: 'role', position: 1 },
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope', position: 2 }
    ]);
    expect(commands.get('pm:revoke')?.targets).toEqual([
      { kind: 'identity', mention: true, position: 0 },
      { kind: 'role', position: 1 },
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope', position: 2 }
    ]);
    expect(commands.get('plugin:enable')?.targets).toEqual([
      { kind: 'plugin', position: 0 },
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope', position: 1 }
    ]);
    expect(commands.get('plugin:config')?.targets).toEqual([
      { kind: 'plugin', position: 0 },
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope' }
    ]);
    expect(commands.get('pm:who-can')?.targets).toEqual([
      { kind: 'permission', position: 0 },
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope', position: 1 }
    ]);
    expect(commands.get('gm:mode')?.targets).toEqual([
      { kind: 'group', flag: ['group', 'chat-id'], fallback: 'current_group', position: 1 }
    ]);
    expect(commands.get('gm:health')?.targets).toEqual([
      { kind: 'group', flag: ['group', 'chat-id'], fallback: 'current_group', position: 0 }
    ]);
  });

  it('keeps plugin lifecycle commands dangerous and centrally authorized', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('plugin:install')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'plugin.install',
      auditAction: 'plugin.installed',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:install-source')).toMatchObject({
      permission: 'plugin.install',
      auditAction: 'plugin.installed',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:update')).toMatchObject({
      permission: 'plugin.update',
      auditAction: 'plugin.updated',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:remove')).toMatchObject({
      permission: 'plugin.remove',
      auditAction: 'plugin.removed',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:removal-abandon')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      permission: 'plugin.remove',
      auditAction: 'plugin.removal.consumer_abandoned',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:verify')).toMatchObject({
      permission: 'plugin.trust',
      auditAction: 'plugin.verified',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:trust')).toMatchObject({
      permission: 'plugin.trust',
      auditAction: 'plugin.trust.updated',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('plugin:reload')).toMatchObject({
      permission: 'plugin.update',
      auditAction: 'plugin.reload.requested',
      mutation: 'durable',
      dangerous: true
    });
  });

  it('keeps language lifecycle commands intentional and centrally authorized', () => {
    const commands = coreCommandMetadata();

    expect(commands.get('language:uninstall')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      auditAction: 'language.uninstalled',
      mutation: 'durable',
      dangerous: true
    });
    expect(commands.get('language:reload')).toMatchObject({
      plane: 'bot_admin',
      invocation: 'private_only',
      requiredAccessPlane: 'bot_admin',
      auditAction: 'language.reloaded',
      mutation: 'cache'
    });
    expect(commands.get('language:reload')?.dangerous).toBeFalsy();
  });
});

function coreCommandMetadata() {
  const router = new CommandRouter();
  const i18n = new I18nService();

  registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
  registerSubownerCommands(router, {} as never);
  registerAccountCommands(router, {} as never);
  registerAuditCommands(router, {} as never);
  registerPermissionCommands(router, {} as never);
  registerGroupCommands(router, {} as never);
  registerScopeCommands(router, {} as never);
  registerOpsCommands(router, {} as never, {} as never);
  registerPluginCommands(router, {} as never, {} as never);
  registerLanguageCommands(router, i18n);

  return new Map(router.listCommands().map((command) => [
    commandKey(command.namespace, command.subcommand),
    command.metadata
  ]));
}
