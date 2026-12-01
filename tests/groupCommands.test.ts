import { describe, expect, it, vi } from 'vitest';
import { ManagementMode } from '@prisma/client';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import type { GroupManager } from '../src/platform/governance/groups/groupManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

const TARGET_GROUP_ID = '120363427548927966@g.us';

describe('group management commands', () => {
  it('allows add-group and leave to be invoked with explicit group chat ids', () => {
    const { router } = createHarness();

    const addGroup = findCommand(router, 'add-group');
    const leave = findCommand(router, 'leave');

    expect(addGroup?.metadata.invocation).toBe('either');
    expect(addGroup?.metadata.help?.usage).toBe('/gm add-group [chatId]');
    expect(leave?.metadata.invocation).toBe('either');
    expect(leave?.metadata.help?.usage).toBe('/gm leave [chatId]');
  });

  it('allows mode and health to be invoked with explicit group chat ids', () => {
    const { router } = createHarness();

    const mode = findCommand(router, 'mode');
    const health = findCommand(router, 'health');

    expect(mode?.metadata.invocation).toBe('either');
    expect(mode?.metadata.help?.usage).toBe('/gm mode MODE [chatId|--group chatId]');
    expect(health?.metadata.invocation).toBe('either');
    expect(health?.metadata.help?.usage).toBe('/gm health [chatId|--group chatId]');
  });

  it('creates a member collection as a group bundle; the retired community kind is refused', async () => {
    const { router, newScope } = createHarness();
    const transport = new MockTransportAdapter();
    await route(router, '/gm new-scope MEMBER_COLLECTION Topo', privateMessage(), transport);
    expect(newScope).toHaveBeenLastCalledWith('admin@c.us', 'GROUP_BUNDLE', 'Topo', { memberCollection: true });
    await route(router, '/gm new-scope GROUP_BUNDLE Ops', privateMessage(), transport);
    expect(newScope).toHaveBeenLastCalledWith('admin@c.us', 'GROUP_BUNDLE', 'Ops', { memberCollection: false });
    await expect(route(router, '/gm new-scope COMMUNITY_LIKE Old', privateMessage(), transport))
      .resolves.toMatchObject({ handled: true, response: { text: expect.stringContaining('MEMBER_COLLECTION') } });
    expect(newScope).toHaveBeenCalledTimes(2);
  });

  it('enrolls an explicit group chat id from private chat', async () => {
    const { router, addCurrentGroup, syncGroupCommunityMetadata, syncCurrentGroupMembers } = createHarness();
    const transport = new MockTransportAdapter();

    await expect(route(router, `/gm add-group ${TARGET_GROUP_ID}`, privateMessage(), transport))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Group enrolled with scope scope-1.'
        }
      });

    expect(addCurrentGroup).toHaveBeenCalledWith('admin@c.us', TARGET_GROUP_ID);
    expect(syncGroupCommunityMetadata).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
    expect(syncCurrentGroupMembers).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
  });

  it('keeps enrolling the current group when add-group has no argument in group chat', async () => {
    const { router, addCurrentGroup, syncGroupCommunityMetadata, syncCurrentGroupMembers } = createHarness();
    const transport = new MockTransportAdapter();

    await route(router, '/gm add-group', groupMessage(), transport);

    expect(addCurrentGroup).toHaveBeenCalledWith('admin@c.us', TARGET_GROUP_ID);
    expect(syncGroupCommunityMetadata).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
    expect(syncCurrentGroupMembers).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
  });

  it('asks for a group chat id when add-group has no private target', async () => {
    const { router, addCurrentGroup } = createHarness();

    await expect(route(router, '/gm add-group', privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Run /gm add-group from the group or pass a group chat id.'
        }
      });

    expect(addCurrentGroup).not.toHaveBeenCalled();
  });

  it('marks an explicit group chat id as left from private chat', async () => {
    const { router, markLeft } = createHarness();

    await expect(route(router, `/gm leave ${TARGET_GROUP_ID}`, privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Group marked LEFT. Adapter leave is intentionally not automatic in the MVP.'
        }
      });

    expect(markLeft).toHaveBeenCalledWith(TARGET_GROUP_ID);
  });

  it('rejects non-group chat ids for targeted leave', async () => {
    const { router, markLeft } = createHarness();

    await expect(route(router, '/gm leave admin@c.us', privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.'
        }
      });

    expect(markLeft).not.toHaveBeenCalled();
  });

  it('rejects non-group chat ids for targeted attach', async () => {
    const { router, attach } = createHarness();

    await expect(route(router, '/gm attach scope-1 admin@c.us', privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.'
        }
      });

    expect(attach).not.toHaveBeenCalled();
  });

  it('attaches and syncs an explicit group chat id from private chat', async () => {
    const { router, attach, syncGroupCommunityMetadata, syncCurrentGroupMembers } = createHarness();
    const transport = new MockTransportAdapter();

    await expect(route(router, `/gm attach scope-1 ${TARGET_GROUP_ID}`, privateMessage(), transport))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: `Attached ${TARGET_GROUP_ID} to scope-1.`
        }
      });

    expect(attach).toHaveBeenCalledWith('scope-1', TARGET_GROUP_ID);
    expect(syncGroupCommunityMetadata).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
    expect(syncCurrentGroupMembers).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
  });

  it('sets management mode for an explicit group chat id from private chat', async () => {
    const { router, setMode } = createHarness();

    await expect(route(router, `/gm mode MANAGE ${TARGET_GROUP_ID}`, privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Management mode set to MANAGE.'
        }
      });

    expect(setMode).toHaveBeenCalledWith(TARGET_GROUP_ID, ManagementMode.MANAGE);
  });

  it('checks health for an explicit group chat id from private chat', async () => {
    const { router, health } = createHarness();
    const transport = new MockTransportAdapter();

    await expect(route(router, `/gm health ${TARGET_GROUP_ID}`, privateMessage(), transport))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'healthy'
        }
      });

    expect(health).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
  });
});

function createHarness(): {
  router: CommandRouter;
  addCurrentGroup: ReturnType<typeof vi.fn>;
  syncGroupCommunityMetadata: ReturnType<typeof vi.fn>;
  syncCurrentGroupMembers: ReturnType<typeof vi.fn>;
  attach: ReturnType<typeof vi.fn>;
  markLeft: ReturnType<typeof vi.fn>;
  setMode: ReturnType<typeof vi.fn>;
  health: ReturnType<typeof vi.fn>;
  newScope: ReturnType<typeof vi.fn>;
} {
  const addCurrentGroup = vi.fn(async () => 'scope-1');
  const syncGroupCommunityMetadata = vi.fn(async () => null);
  const syncCurrentGroupMembers = vi.fn(async () => 0);
  const attach = vi.fn(async () => undefined);
  const markLeft = vi.fn(async () => undefined);
  const setMode = vi.fn(async () => undefined);
  const health = vi.fn(async () => 'healthy');
  const newScope = vi.fn(async () => 'scope-new');
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);

  registerGroupCommands(router, {
    addCurrentGroup,
    syncGroupCommunityMetadata,
    syncCurrentGroupMembers,
    attach,
    markLeft,
    setMode,
    health,
    newScope
  } as unknown as GroupManager);

  return {
    router,
    addCurrentGroup,
    syncGroupCommunityMetadata,
    syncCurrentGroupMembers,
    attach,
    markLeft,
    setMode,
    health,
    newScope
  };
}

async function route(
  router: CommandRouter,
  body: string,
  message: NormalizedMessage,
  transport = new MockTransportAdapter()
) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }

  return router.route({
    message: { ...message, body },
    command,
    transport,
    actor: testMessageActor(message.senderWid, [message.senderWid], { fromMe: message.fromMe })
  });
}

function findCommand(router: CommandRouter, subcommand: string) {
  return router.listCommands().find((command) => command.namespace === 'gm' && command.subcommand === subcommand);
}

function privateMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: 'admin@c.us',
    context: 'private'
  });
}

function groupMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: TARGET_GROUP_ID,
    context: 'group'
  });
}

function message(input: { body: string; chatId: string; context: 'private' | 'group' }): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: input.context
  };
}
