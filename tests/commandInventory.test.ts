import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRouter, type RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { registerHelpCommand } from '../src/adminBot/router/help';
import { registerAccountCommands } from '../src/adminBot/commands/accountCommands';
import { registerAuditCommands } from '../src/platform/audit';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import { I18nService, registerLanguageCommands } from '../src/platform/i18n';
import { registerOpsCommands } from '../src/platform/operations';
import { registerOwnerCommands } from '../src/adminBot/commands/ownerCommands';
import { registerPermissionCommands } from '../src/adminBot/commands/permissionCommands';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { registerScopeCommands } from '../src/adminBot/commands/scopeCommands';
import { registerSubownerCommands } from '../src/adminBot/commands/subownerCommands';
import { DEFAULT_PLUGINS } from '../src/platform/pluginRuntime/registry';

describe('command inventory', () => {
  it('keeps the core runtime command family inventory intentional', () => {
    const commands = registeredRuntimeCommands();

    expect(commands).toHaveLength(86);
    expect(namespaceCounts(commands)).toEqual({
      am: 7,
      audit: 3,
      chatarchive: 1,
      gm: 16,
      help: 1,
      language: 9,
      om: 7,
      ops: 3,
      plugin: 18,
      pm: 13,
      scope: 4,
      so: 3,
      whoami: 1
    });
    expect(commands.some((command) => command.namespace === 'archive')).toBe(false);
    expect(commands.some((command) => command.namespace === 'history')).toBe(false);
  });

  it('keeps the README runtime command block in sync with registered documented commands', () => {
    const readmeCommands = readmeRuntimeCommands();
    const registeredCommands = new Set(
      registeredRuntimeCommands()
        .filter((command) => (command.metadata.help && !command.metadata.help.hidden) || command.namespace === 'help')
        .map(formatCommand)
    );

    expect(readmeCommands).toEqual(registeredCommands);
  });
});

function registeredRuntimeCommands(): RegisteredCommand[] {
  const router = new CommandRouter();
  const i18n = new I18nService();

  registerHelpCommand(router);
  registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
  registerSubownerCommands(router, {} as never);
  registerAccountCommands(router, {} as never);
  registerAuditCommands(router, {} as never);
  registerPermissionCommands(router, {} as never);
  registerGroupCommands(router, {} as never);
  registerScopeCommands(router, {} as never);
  registerOpsCommands(router, {} as never, {} as never);
  registerChatArchiveCommands(router, {
    archive: {} as never,
    access: {} as never,
    exporter: {} as never,
    runtimeConfig: {} as never,
    config: {} as never,
    flowEngine: {
      register: () => undefined,
      registerPromptHandler: () => undefined
    } as never
  });
  registerPluginCommands(router, {} as never, {} as never);
  registerLanguageCommands(router, i18n);
  for (const plugin of DEFAULT_PLUGINS) {
    plugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: {} as never,
      queue: {} as never,
      i18n
    });
  }

  return router.listCommands();
}

function namespaceCounts(commands: RegisteredCommand[]): Record<string, number> {
  return Object.fromEntries(
    [...commands.reduce((counts, command) => {
      counts.set(command.namespace, (counts.get(command.namespace) ?? 0) + 1);
      return counts;
    }, new Map<string, number>())].sort(([left], [right]) => left.localeCompare(right))
  );
}

function readmeRuntimeCommands(): Set<string> {
  const readme = readFileSync(path.join(process.cwd(), 'docs/operations-reference.md'), 'utf8');
  const match = readme.match(/<!-- runtime-command-list:start -->([\s\S]*?)<!-- runtime-command-list:end -->/);
  if (!match?.[1]) {
    throw new Error('docs/operations-reference.md is missing the runtime command list markers.');
  }
  return new Set(
    [...match[1].matchAll(/\/[a-z][a-z0-9_-]*(?:\s+[a-z][a-z0-9_-]*)?/g)]
      .map((command) => command[0].trim())
      .sort()
  );
}

function formatCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}
