import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter, type RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages, registerHelpCommand } from '../src/adminBot/router/help';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { registerSubscriptions } from '../src/adminBot/commands/subscriptions';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { operatorConsoleActionsByCommand } from '../src/platform/operatorConsole/actionDefinitions';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('command inventory', () => {
  it('keeps the core runtime command family inventory intentional', () => {
    const commands = registeredCoreRouter().listCommands();

    expect(namespaceCounts(commands)).toEqual({ chatarchive: 1, help: 1, subscriptions: 1 });
    for (const { metadata } of commands) {
      if (metadata.mutation !== 'none') expect(metadata.auditAction).toBeTruthy();
    }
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
      '/om new-owner', '/so list', '/whoami', '/am list', '/audit recent', '/ops outbox', '/plugin list', '/pm roles', '/language list',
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

  registerHelpCommand(router);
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
