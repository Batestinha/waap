import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter, type RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages, registerHelpCommand } from '../src/adminBot/router/help';
import { registerAccountCommands } from '../src/adminBot/commands/accountCommands';
import { registerAuditCommands } from '../src/platform/audit';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import { I18nService, registerLanguageCommands } from '../src/platform/i18n';
import { registerOpsCommands } from '../src/platform/operations';
import { registerOwnerCommands } from '../src/adminBot/commands/ownerCommands';
import { registerPermissionCommands } from '../src/adminBot/commands/permissionCommands';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { registerSubownerCommands } from '../src/adminBot/commands/subownerCommands';
import { registerSubscriptions } from '../src/adminBot/commands/subscriptions';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { operatorConsoleActionsByCommand } from '../src/platform/operatorConsole/actionDefinitions';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('command inventory', () => {
  it('keeps the core runtime command family inventory intentional', () => {
    const commands = registeredCoreRouter().listCommands();

    expect(commands).toHaveLength(68);
    expect(namespaceCounts(commands)).toEqual({
      am: 7,
      audit: 3,
      chatarchive: 1,
      gm: 7,
      help: 1,
      language: 9,
      om: 7,
      ops: 3,
      plugin: 17,
      pm: 8,
      so: 3,
      subscriptions: 1,
      whoami: 1
    });
    expect(commands.some((command) => command.namespace === 'archive')).toBe(false);
    expect(commands.some((command) => command.namespace === 'history')).toBe(false);
  });

  it('keeps the operations reference runtime command block in sync with registered documented commands', () => {
    const documentedCommands = documentedRuntimeCommands();
    const registeredCommands = new Set(
      registeredCoreRouter().listCommands()
        .filter((command) => (command.metadata.help && !command.metadata.help.hidden) || command.namespace === 'help')
        .map(formatCommand)
    );

    expect(documentedCommands).toEqual(registeredCommands);
  });

  it('omits retired commands from the router, help and console discovery and prevents dispatch', async () => {
    const authorize = vi.fn(async () => ({ allowed: true }));
    const router = registeredCoreRouter(new CommandRouter({ authorize } as never));
    const registered = router.listCommands();
    const names = new Set(registered.map(formatCommand));
    const catalog = operatorConsoleActionsByCommand();
    const help = buildHelpMessages(registered, { knownType: 'bot_admin', accessPlanes: ['bot_admin'] }, (key) => key).join('\n');
    const transport = new MockTransportAdapter();
    const actor = testMessageActor('owner@c.us');
    const retired = [
      '/gm add-group', '/gm mode', '/gm new-scope', '/gm list', '/gm discover', '/gm attach', '/gm detach',
      '/gm community-policy', '/gm community-inherit',
      '/scope list', '/scope dump', '/scope tree', '/scope delete',
      '/pm grant', '/pm revoke', '/pm allow', '/pm deny', '/pm clear-override',
      '/plugin test', '/chatarchive delivery',
      '/archive', '/history', '/claim',
      ...['status', 'suspend', 'expel', 'lift', 'extend', 'cases', 'warn', 'pardon', 'warnings', 'lock', 'unlock',
        'test', 'resolve'].map((command) => `/mod ${command}`),
      '/subgroup create', '/title', '/description', '/pin', '/unpin'
    ];

    for (const body of retired) {
      expect(names.has(body), body).toBe(false);
      expect(catalog.has(body), body).toBe(false);
      expect(help, body).not.toContain(body);
      if (body === '/chatarchive delivery') continue; // Invalid archive arguments are covered by chatArchiveCommands.test.
      await expect(router.route({
        message: { body, chatId: 'owner@c.us', senderWid: 'owner@c.us', context: 'private' } as NormalizedMessage,
        command: parseCommand(body)!,
        actor,
        transport
      }), body).resolves.toMatchObject({ outcome: 'unhandled', handled: false });
    }
    expect(authorize).not.toHaveBeenCalled();
  });
});

function registeredCoreRouter(router = new CommandRouter()): CommandRouter {
  const i18n = new I18nService();

  registerHelpCommand(router);
  registerOwnerCommands(router, {} as never, {} as never, async () => undefined);
  registerSubownerCommands(router, {} as never);
  registerAccountCommands(router, {} as never);
  registerAuditCommands(router, {} as never);
  registerPermissionCommands(router, {} as never);
  registerGroupCommands(router, {} as never);
  registerOpsCommands(router, {} as never, {} as never);
  registerSubscriptions(router);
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
  return router;
}

function namespaceCounts(commands: RegisteredCommand[]): Record<string, number> {
  return Object.fromEntries(
    [...commands.reduce((counts, command) => {
      counts.set(command.namespace, (counts.get(command.namespace) ?? 0) + 1);
      return counts;
    }, new Map<string, number>())].sort(([left], [right]) => left.localeCompare(right))
  );
}

function documentedRuntimeCommands(): Set<string> {
  const operationsReference = readFileSync(path.join(process.cwd(), 'docs/operations-reference.md'), 'utf8');
  const match = operationsReference.match(/<!-- runtime-command-list:start -->([\s\S]*?)<!-- runtime-command-list:end -->/);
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
