import { describe, expect, it } from 'vitest';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { resolveCommandMetadata } from '../src/adminBot/router/commandMetadata';
import { resolveCommandTargets } from '../src/adminBot/router/commandTargets';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('command target resolution', () => {
  it('resolves explicit flag targets and removes them from remaining args', () => {
    const resolution = resolveCommandTargets({
      metadata: resolveCommandMetadata({
        plane: 'bot_admin',
        mutation: 'durable',
        targets: [
          { kind: 'plugin', position: 0, required: true },
          { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope', required: true }
        ]
      }),
      command: command('/plugin config official.insights --scope scope-1 enabled=true'),
      message: privateMessage()
    });

    expect(resolution).toMatchObject({
      ok: true,
      targets: {
        plugin: { kind: 'plugin', id: 'official.insights', source: 'position' },
        scope: { kind: 'scope', id: 'scope-1', source: 'flag' }
      },
      remainingArgs: ['enabled=true']
    });
  });

  it('resolves positional targets after target flags are stripped', () => {
    const resolution = resolveCommandTargets({
      metadata: resolveCommandMetadata({
        plane: 'bot_admin',
        mutation: 'cache',
        targets: [
          { kind: 'permission', position: 0, required: true },
          { kind: 'scope', position: 1, flag: 'scope', fallback: 'current_scope' }
        ]
      }),
      command: command('/pm who-can plugin.configure scope-2'),
      message: privateMessage()
    });

    expect(resolution).toMatchObject({
      ok: true,
      targets: {
        permission: { kind: 'permission', id: 'plugin.configure', source: 'position' },
        scope: { kind: 'scope', id: 'scope-2', source: 'position' }
      },
      remainingArgs: []
    });
  });

  it('falls back to the current scope when the command permits it', () => {
    const resolution = resolveCommandTargets({
      metadata: resolveCommandMetadata({
        plane: 'bot_admin',
        mutation: 'cache',
        targets: [
          { kind: 'permission', position: 0, required: true },
          { kind: 'scope', position: 1, flag: 'scope', fallback: 'current_scope' }
        ]
      }),
      command: command('/pm who-can plugin.configure'),
      message: privateMessage(),
      scopeId: 'scope-current'
    });

    expect(resolution).toMatchObject({
      ok: true,
      targets: {
        permission: { id: 'plugin.configure', source: 'position' },
        scope: { id: 'scope-current', source: 'current_scope' }
      },
      remainingArgs: []
    });
  });

  it('denies required targets with no explicit value or fallback', () => {
    const resolution = resolveCommandTargets({
      metadata: resolveCommandMetadata({
        plane: 'bot_admin',
        mutation: 'cache',
        targets: [{ kind: 'group', flag: 'group', required: true }]
      }),
      command: command('/gm health'),
      message: privateMessage()
    });

    expect(resolution).toMatchObject({
      ok: false,
      reason: 'Missing required group target. Supply --group <group>.',
      remainingArgs: []
    });
  });

  it('can resolve the current group as a target with the database id attached', () => {
    const resolution = resolveCommandTargets({
      metadata: resolveCommandMetadata({
        plane: 'group_operation',
        mutation: 'cache',
        targets: [{ kind: 'group', flag: 'group', fallback: 'current_group', required: true }]
      }),
      command: command('/gm health'),
      message: groupMessage(),
      groupId: 'group-db-1',
      groupWid: '123@g.us'
    });

    expect(resolution).toMatchObject({
      ok: true,
      targets: {
        group: { kind: 'group', id: '123@g.us', source: 'current_group', dbId: 'group-db-1' }
      },
      remainingArgs: []
    });
  });
});

function command(body: string) {
  const parsed = parseCommand(body);
  if (!parsed) {
    throw new Error(`Expected command: ${body}`);
  }
  return parsed;
}

function privateMessage(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/test',
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'private'
  };
}

function groupMessage(): NormalizedMessage {
  return {
    ...privateMessage(),
    chatId: '123@g.us',
    authorWid: 'user@c.us',
    context: 'group'
  };
}
