import { describe, expect, it, vi } from 'vitest';
import { replayTargetChatIds, replayTargetChats, uniqueRuntimeChatIds, uniqueRuntimeChatTargets } from '../src/runtime/accountRuntime/chatArchiveReplayTargets';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('chat archive replay targets', () => {
  it('uses explicit chat selections without live discovery', async () => {
    const groups = {
      discover: vi.fn(),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(),
      getKnownContacts: vi.fn()
    };

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      identityAddresses(),
      'allKnownNonEmptyChats',
      ' selected@g.us ',
      ['selected@g.us', 'alice@s.whatsapp.net']
    )).resolves.toEqual(['selected@g.us', 'alice@s.whatsapp.net']);
    expect(groups.discover).not.toHaveBeenCalled();
    expect(transport.getKnownChats).not.toHaveBeenCalled();
    expect(transport.getKnownContacts).not.toHaveBeenCalled();
  });

  it('routes explicit private replay selections through the authoritative address service', async () => {
    const groups = { discover: vi.fn(), listGroups: vi.fn() };
    const transport = { getKnownChats: vi.fn(), getKnownContacts: vi.fn() };
    const addresses = new IdentityAddressTestDouble([{
      wid: '351999000104@c.us',
      aliases: ['351999000104@c.us', '75570285142027@lid'],
      deliveryChatId: '75570285142027@lid'
    }]);

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      addresses,
      'knownPrivateChats',
      '351999000104@c.us'
    )).resolves.toEqual(['75570285142027@lid']);
    expect(groups.discover).not.toHaveBeenCalled();
    expect(transport.getKnownContacts).not.toHaveBeenCalled();
  });

  it('discovers groups and known chats for broad replay', async () => {
    const groups = {
      discover: vi.fn(async () => [
        { chatId: 'group-a@g.us' },
        { chatId: 'group-a@g.us' },
        { chatId: 'group-b@g.us' }
      ]),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => [
        { chatId: 'alice@s.whatsapp.net', displayName: 'Alice', context: 'private' },
        { chatId: ' group-b@g.us ', context: 'group' },
        { chatId: 'bob@s.whatsapp.net', context: 'private' },
        { chatId: 'alice@s.whatsapp.net', context: 'private' }
      ]),
      getKnownContacts: vi.fn(async () => [
        { wid: 'ignored-contact@s.whatsapp.net' }
      ])
    };

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      identityAddresses(),
      'allKnownNonEmptyChats'
    )).resolves.toEqual([
      'group-a@g.us',
      'group-b@g.us',
      'alice@s.whatsapp.net',
      'bob@s.whatsapp.net'
    ]);
    expect(groups.discover).toHaveBeenCalledWith(transport);
    expect(groups.listGroups).not.toHaveBeenCalled();
    expect(transport.getKnownChats).toHaveBeenCalled();
    expect(transport.getKnownContacts).not.toHaveBeenCalled();
  });

  it('preserves display names from known chats for broad replay targets', async () => {
    const groups = {
      discover: vi.fn(async () => [
        { chatId: 'group-a@g.us', displayName: 'Group A' }
      ]),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => [
        { chatId: '153176149872686@lid', displayName: 'Readable Contact', context: 'private' },
        { chatId: 'group-a@g.us', context: 'group' }
      ]),
      getKnownContacts: vi.fn(async () => [])
    };

    await expect(replayTargetChats(
      groups as never,
      transport as never,
      identityAddresses(),
      'allKnownNonEmptyChats'
    )).resolves.toEqual([
      { chatId: 'group-a@g.us', displayName: 'Group A' },
      { chatId: '153176149872686@lid', displayName: 'Readable Contact' }
    ]);
  });

  it('falls back to private contacts when known chat discovery has no private chats', async () => {
    const groups = {
      discover: vi.fn(async () => [{ chatId: 'group-a@g.us' }]),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => [
        { chatId: 'group-a@g.us', context: 'group' },
        { chatId: 'group-b@g.us', context: 'group' }
      ]),
      getKnownContacts: vi.fn(async () => [
        { wid: 'alice@s.whatsapp.net' },
        { wid: 'group-b@g.us' },
        { wid: 'bob@s.whatsapp.net' },
        { wid: 'alice@s.whatsapp.net' }
      ])
    };

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      identityAddresses(),
      'allKnownNonEmptyChats'
    )).resolves.toEqual([
      'group-a@g.us',
      'group-b@g.us',
      'alice@s.whatsapp.net',
      'bob@s.whatsapp.net'
    ]);
    expect(transport.getKnownContacts).toHaveBeenCalledOnce();
  });

  it('bounds high-cardinality private identity resolution to four concurrent lookups', async () => {
    const privateChats = Array.from({ length: 25 }, (_, index) => ({
      chatId: `contact-${index}@s.whatsapp.net`,
      context: 'private' as const
    }));
    const groups = {
      discover: vi.fn(async () => []),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => privateChats),
      getKnownContacts: vi.fn()
    };
    let activeResolutions = 0;
    let peakResolutions = 0;
    const addresses = {
      resolve: vi.fn(async (chatId: string) => {
        activeResolutions += 1;
        peakResolutions = Math.max(peakResolutions, activeResolutions);
        await new Promise((resolve) => setTimeout(resolve, 1));
        activeResolutions -= 1;
        return { deliveryChatId: chatId };
      })
    };

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      addresses as never,
      'allKnownNonEmptyChats'
    )).resolves.toEqual(privateChats.map((chat) => chat.chatId));
    expect(addresses.resolve).toHaveBeenCalledTimes(privateChats.length);
    expect(peakResolutions).toBe(4);
    expect(transport.getKnownContacts).not.toHaveBeenCalled();
  });

  it('uses contact-backed private aliases for private-only replay', async () => {
    const groups = {
      discover: vi.fn(),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => [
        { chatId: 'unknown@s.whatsapp.net', context: 'private' },
        { chatId: 'group@g.us', context: 'group' }
      ]),
      getKnownContacts: vi.fn(async () => [
        { wid: 'alice@s.whatsapp.net', displayName: 'Alice' },
        { wid: 'group@g.us', displayName: 'Group' }
      ])
    };

    await expect(replayTargetChats(
      groups as never,
      transport as never,
      identityAddresses(),
      'knownPrivateChats'
    )).resolves.toEqual([
      { chatId: 'alice@s.whatsapp.net', displayName: 'Alice' }
    ]);
    expect(groups.discover).not.toHaveBeenCalled();
    expect(groups.listGroups).not.toHaveBeenCalled();
    expect(transport.getKnownChats).not.toHaveBeenCalled();
    expect(transport.getKnownContacts).toHaveBeenCalled();
  });

  it('continues broad replay with discovered groups when known chat discovery fails', async () => {
    const groups = {
      discover: vi.fn(async () => [{ chatId: 'group-a@g.us' }]),
      listGroups: vi.fn()
    };
    const transport = {
      getKnownChats: vi.fn(async () => {
        throw new Error('web unavailable');
      }),
      getKnownContacts: vi.fn(async () => [])
    };

    await expect(replayTargetChatIds(
      groups as never,
      transport as never,
      identityAddresses(),
      'allKnownNonEmptyChats'
    )).resolves.toEqual(['group-a@g.us']);
  });

  it('defaults policy replay to enrolled groups only', async () => {
    const groups = {
      discover: vi.fn(),
      listGroups: vi.fn(async () => ({
        ok: true,
        groups: [{ chatId: 'enrolled@g.us' }]
      }))
    };
    const transport = {
      getKnownChats: vi.fn(async () => [{ chatId: 'alice@s.whatsapp.net', context: 'private' }]),
      getKnownContacts: vi.fn(async () => [{ wid: 'alice@s.whatsapp.net' }])
    };

    await expect(replayTargetChatIds(groups as never, transport as never, identityAddresses(), 'policy'))
      .resolves.toEqual(['enrolled@g.us']);
    expect(groups.listGroups).toHaveBeenCalledWith('ENROLLED');
    expect(groups.discover).not.toHaveBeenCalled();
    expect(transport.getKnownChats).not.toHaveBeenCalled();
    expect(transport.getKnownContacts).not.toHaveBeenCalled();
  });

  it('reports list failures as operator-facing bad requests', async () => {
    const groups = {
      discover: vi.fn(),
      listGroups: vi.fn(async () => ({ ok: false, filter: 'ENROLLED' }))
    };

    await expect(replayTargetChatIds(groups as never, {} as never, identityAddresses()))
      .rejects.toMatchObject({
        statusCode: 400,
        message: 'Unable to list enrolled archive groups for filter "ENROLLED".'
      });
  });

  it('normalizes chat ids without reordering unique values', () => {
    expect(uniqueRuntimeChatIds([' a ', undefined, '', 'b', 'a'])).toEqual(['a', 'b']);
  });

  it('normalizes chat targets without losing later display names', () => {
    expect(uniqueRuntimeChatTargets([
      { chatId: ' alice@lid ' },
      { chatId: 'bob@lid', displayName: 'Bob' },
      { chatId: 'alice@lid', displayName: 'Alice' },
      { chatId: 'bob@lid', displayName: 'Ignored Bob' }
    ])).toEqual([
      { chatId: 'alice@lid', displayName: 'Alice' },
      { chatId: 'bob@lid', displayName: 'Bob' }
    ]);
  });
});

function identityAddresses(): IdentityAddressTestDouble {
  return new IdentityAddressTestDouble();
}
