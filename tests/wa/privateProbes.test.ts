import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  detectPrivateProbe,
  executePrivateProbe,
  formatSerializedPrivateProbeError,
  type PrivateProbePage
} from '../../src/platform/transport/privateProbes';

describe('WhatsApp private probes', () => {
  it('detects community creation under the current module name', async () => {
    await withPageGlobals({
      require: (moduleName: string) => {
        if (moduleName === 'WAWebCommunityCreateJob') {
          return { createCommunity: vi.fn() };
        }
        throw new Error(`missing ${moduleName}`);
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'community.create')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebCommunityCreateJob.'
      });
    });
  });

  it('detects community creation under an alternate module name', async () => {
    await withPageGlobals({
      require: (moduleName: string) => {
        if (moduleName === 'WAWebCommunityCreateUtils') {
          return { create: vi.fn() };
        }
        throw new Error(`missing ${moduleName}`);
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'community.create')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebCommunityCreateUtils.'
      });
    });
  });

  it('reports unsupported when required private modules are absent', async () => {
    await withPageGlobals({
      require: () => {
        throw new Error('missing');
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'group.invite.reset')).resolves.toMatchObject({
        status: 'unsupported',
        detail: 'Missing module: WAWebWidFactory.'
      });
    });
  });

  it('installs the esbuild name helper before serialized page probe execution', async () => {
    await withPageGlobals({
      Debug: { VERSION_STR: '2.3000.1' }
    }, async () => {
      await expect(detectPrivateProbe(serializingPage(), 'session.webVersion.read')).resolves.toMatchObject({
        status: 'available',
        detail: 'Detected WhatsApp Web build 2.3000.1.'
      });
    });
  });

  it('reads poll vote rows directly from the WhatsApp Web vote table', async () => {
    const storedPollId = 'true_group@g.us_3EB0POLL_sender:25@lid';
    const webPollId = 'true_group@g.us_3EB0POLL_sender@lid';
    const pollMessage = {
      id: { _serialized: webPollId },
      pollOptions: [
        { localId: 0, name: '1) Going' },
        { localId: 1, name: '2) Need a ride' }
      ]
    };
    const rowsByParent = new Map<string, unknown[]>([
      [webPollId, [
        {
          sender: { user: 'voter', server: 'lid' },
          senderTimestampMs: 1784233166156,
          selectedOptionLocalIds: Uint8Array.from([1]).buffer
        }
      ]]
    ]);

    await withPageGlobals({
      WWebJS: {
        getMessageModel: (message: typeof pollMessage) => message
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebCollections':
            return {
              Msg: {
                get: (messageId: string) => messageId === webPollId ? pollMessage : undefined,
                getMessagesById: async (messageIds: string[]) => ({
                  messages: messageIds.flatMap((messageId) => messageId === webPollId ? [pollMessage] : [])
                })
              }
            };
          case 'WAWebMsgKey':
            return { fromString: (messageId: string) => ({ toString: () => messageId }) };
          case 'WAWebPollsVotesSchema':
            return {
              getTable: () => ({
                equals: async (_fields: string[], parentKey: string) => rowsByParent.get(parentKey) ?? []
              })
            };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'poll.votes.read')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe(fakePage(), 'poll.votes.read', {
        pollWaMsgIds: [storedPollId, webPollId]
      })).resolves.toEqual([
        {
          pollWaMsgId: webPollId,
          pollChatId: 'group@g.us',
          voterWid: 'voter@lid',
          selectedOptions: [{ id: '1', name: '2) Need a ride', number: 2 }],
          selectedOptionIds: ['1'],
          selectedOptionNames: ['2) Need a ride'],
          selectedOptionNumbers: [2],
          interactedAt: '2026-07-16T20:19:26.156Z'
        }
      ]);
    });
  });

  it('materializes orphan poll vote rows before reading the WhatsApp Web vote table', async () => {
    const pollId = 'true_group@g.us_3EB0POLL_sender@lid';
    const pollMessage = {
      id: {
        _serialized: pollId,
        remote: { _serialized: 'group@g.us' }
      },
      pollOptions: [{ localId: 0, name: '1) Going' }]
    };
    const rowsByParent = new Map<string, unknown[]>();
    const processOrphansForNewMsg = vi.fn(async () => {
      rowsByParent.set(pollId, [
        {
          sender: { user: 'voter', server: 'lid' },
          senderTimestampMs: 1784233166156,
          selectedOptionLocalIds: Uint8Array.from([0]).buffer
        }
      ]);
    });
    const frontendSendAndReceive = vi.fn(async () => undefined);
    const openChatBottom = vi.fn(() => new Promise(() => undefined));
    const bulkGetByParentMsgKey = vi.fn(async (parentKeys: Array<{ toString(): string }>) =>
      rowsByParent.get(parentKeys[0]?.toString?.() ?? '') ?? []);

    await withPageGlobals({
      WWebJS: {
        getMessageModel: (message: typeof pollMessage) => message
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebCollections':
            return {
              Chat: {
                get: () => ({ id: 'group@g.us' })
              },
              Msg: {
                get: (messageId: string) => messageId === pollId ? pollMessage : undefined,
                getMessagesById: async () => ({ messages: [] })
              }
            };
          case 'WAWebMsgKey':
            return { fromString: (messageId: string) => ({ toString: () => messageId }) };
          case 'WAWebPollsVotesSchema':
            return {
              getTable: () => ({
                equals: async () => []
              })
            };
          case 'WAWebAddonPollVoteTableMode':
            return { pollVoteTableMode: { bulkGetByParentMsgKey } };
          case 'WAWebDBProcessOrphansForNewMsg':
            return { processOrphansForNewMsg };
          case 'WAWebBackendApi':
            return { frontendSendAndReceive };
          case 'WAWebCmd':
            return { Cmd: { openChatBottom } };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'poll.votes.read', {
        pollWaMsgId: pollId
      })).resolves.toEqual([
        {
          pollWaMsgId: pollId,
          pollChatId: 'group@g.us',
          voterWid: 'voter@lid',
          selectedOptions: [{ id: '0', name: '1) Going', number: 1 }],
          selectedOptionIds: ['0'],
          selectedOptionNames: ['1) Going'],
          selectedOptionNumbers: [1],
          interactedAt: '2026-07-16T20:19:26.156Z'
        }
      ]);
    });

    expect(processOrphansForNewMsg).toHaveBeenCalledWith(pollMessage);
    expect(openChatBottom).toHaveBeenCalled();
    expect(frontendSendAndReceive).toHaveBeenCalledWith('checkOrphanMutations', {
      msgIds: [pollId],
      chatIds: ['group@g.us'],
      threadIds: []
    });
    expect(bulkGetByParentMsgKey).toHaveBeenCalledWith([expect.objectContaining({
      toString: expect.any(Function)
    })]);
  });

  it('forces poll addon hydration and reads the poll vote collection before table fallback', async () => {
    const pollId = 'true_group@g.us_3EB0POLL_sender@lid';
    const pollMessage = {
      id: {
        _serialized: pollId,
        remote: { _serialized: 'group@g.us' }
      },
      pollOptions: [{ localId: 0, name: '1) Going' }]
    };
    const collectionRows: unknown[] = [];
    const hydrateAddons = vi.fn(() => {
      collectionRows.push({
        __x_sender: { user: 'voter', server: 'lid' },
        __x_senderTimestampMs: 1784233166156,
        __x_selectedOptionLocalIds: [0]
      });
    });
    const clearHydrationCache = vi.fn(() => undefined);
    const bulkGetByParentMsgKey = vi.fn(async () => {
      throw new Error('table fallback should not be used when collection is hydrated');
    });

    await withPageGlobals({
      WWebJS: {
        getMessageModel: (message: typeof pollMessage) => message
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebCollections':
            return {
              Msg: {
                get: (messageId: string) => messageId === pollId ? pollMessage : undefined,
                getMessagesById: async () => ({ messages: [] })
              }
            };
          case 'WAWebMsgKey':
            return { fromString: (messageId: string) => ({ toString: () => messageId }) };
          case 'WAWebPollsVotesSchema':
            return {
              getTable: () => ({
                equals: async () => []
              })
            };
          case 'WAWebPollsPollVoteCollection':
            return {
              PollVoteCollection: {
                getForParentAddressingModeInsensitive: () => [{
                  toArray: () => collectionRows
                }]
              }
            };
          case 'WAWebAddonPollVoteTableMode':
            return { pollVoteTableMode: { bulkGetByParentMsgKey } };
          case 'WAWebAddonHydrationUtils':
            return { hydrateAddons, clearHydrationCache };
          case 'WAWebMsgType':
            return { MSG_TYPE: { POLL_UPDATE: 'poll-update' } };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'poll.votes.read', {
        pollWaMsgId: pollId
      })).resolves.toEqual([
        {
          pollWaMsgId: pollId,
          pollChatId: 'group@g.us',
          voterWid: 'voter@lid',
          selectedOptions: [{ id: '0', name: '1) Going', number: 1 }],
          selectedOptionIds: ['0'],
          selectedOptionNames: ['1) Going'],
          selectedOptionNumbers: [1],
          interactedAt: '2026-07-16T20:19:26.156Z'
        }
      ]);
    });

    expect(clearHydrationCache).toHaveBeenCalled();
    expect(hydrateAddons).toHaveBeenCalledWith(expect.objectContaining({
      ids: [pollMessage.id],
      hydrationType: 'poll-update'
    }));
    expect(bulkGetByParentMsgKey).not.toHaveBeenCalled();
  });

  it('continues reading poll vote rows when WhatsApp Web cannot hydrate the poll message', async () => {
    const pollId = 'true_group@g.us_3EB0POLL_sender:25@lid';
    const rowsByParent = new Map<string, unknown[]>([
      [pollId, [
        {
          sender: { user: 'voter', server: 'lid' },
          senderTimestampMs: 1784233166156,
          selectedOptionLocalIds: Uint8Array.from([0]).buffer
        }
      ]]
    ]);

    await withPageGlobals({
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebCollections':
            return {
              Msg: {
                get: () => undefined,
                getMessagesById: async () => {
                  throw new Error('unexpected null chat');
                }
              }
            };
          case 'WAWebMsgKey':
            return { fromString: (messageId: string) => ({ toString: () => messageId }) };
          case 'WAWebPollsVotesSchema':
            return {
              getTable: () => ({
                equals: async (_fields: string[], parentKey: string) => rowsByParent.get(parentKey) ?? []
              })
            };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'poll.votes.read', {
        pollWaMsgId: pollId
      })).resolves.toEqual([
        {
          pollWaMsgId: pollId,
          pollChatId: 'group@g.us',
          voterWid: 'voter@lid',
          selectedOptions: [{ id: '0', number: 1 }],
          selectedOptionIds: ['0'],
          selectedOptionNames: [],
          selectedOptionNumbers: [1],
          interactedAt: '2026-07-16T20:19:26.156Z'
        }
      ]);
    });
  });

  it('links a group to a community through a WhatsApp community iq stanza', async () => {
    const deprecatedCastStanza = vi.fn(async () => ({ tag: 'iq', attrs: {}, content: [] }));
    const wap = {
      generateId: () => 'iq-1',
      wap: (tag: string, attrs: Record<string, unknown>, content: unknown[] = []) => ({ tag, attrs, content })
    };
    await withPageGlobals({
      require: (moduleName: string) => {
        if (moduleName === 'WAWap') return wap;
        if (moduleName === 'WADeprecatedSendIq') return { deprecatedCastStanza };
        throw new Error(`missing ${moduleName}`);
      }
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'community.group.link', {
        groupJid: 'child@g.us',
        communityJid: 'community@g.us'
      })).resolves.toBeNull();
    });

    expect(deprecatedCastStanza).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { id: 'iq-1', to: 'community@g.us', type: 'set', xmlns: 'w:g2' },
      content: [{
        tag: 'link',
        attrs: { link_type: 'sub_group' },
        content: [{ tag: 'group', attrs: { jid: 'child@g.us' }, content: [] }]
      }]
    });
  });

  it('links and unlinks community subgroups through the current WhatsApp job API', async () => {
    const createWid = (wid: string) => ({ _serialized: wid });
    const sendLinkSubgroups = vi.fn(async () => ({
      linkedGroupJids: ['child@g.us'],
      failedGroups: []
    }));
    const sendUnlinkSubgroups = vi.fn(async () => ({
      unlinkedGroupJids: ['child@g.us'],
      failedGroups: []
    }));

    await withPageGlobals({
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebWidFactory':
            return { createWid };
          case 'WAWebGroupCommunityJob':
            return { sendLinkSubgroups, sendUnlinkSubgroups };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'community.group.link')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebGroupCommunityJob.sendLinkSubgroups.'
      });
      await expect(executePrivateProbe(fakePage(), 'community.group.link', {
        groupJid: 'child@g.us',
        communityJid: 'community@g.us'
      })).resolves.toBeNull();
      await expect(detectPrivateProbe(fakePage(), 'community.group.unlink')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebGroupCommunityJob.sendUnlinkSubgroups.'
      });
      await expect(executePrivateProbe(fakePage(), 'community.group.unlink', {
        groupJid: 'child@g.us',
        communityJid: 'community@g.us'
      })).resolves.toBeNull();
    });

    const expectedInput = {
      parentGroupId: createWid('community@g.us'),
      subgroupIds: [createWid('child@g.us')]
    };
    expect(sendLinkSubgroups).toHaveBeenCalledWith(expectedInput);
    expect(sendUnlinkSubgroups).toHaveBeenCalledWith(expectedInput);
  });

  it('turns WhatsApp server status errors into rejected private property writes', async () => {
    await withPageGlobals({
      WWebJS: {
        getChat: vi.fn(async () => ({ id: 'group@g.us' }))
      },
      require: (moduleName: string) => {
        if (moduleName === 'WAWebSetPropertyGroupAction') {
          return {
            setGroupProperty: vi.fn(async () => {
              const error = new Error('server rejected');
              error.name = 'ServerStatusCodeError';
              throw error;
            })
          };
        }
        throw new Error(`missing ${moduleName}`);
      }
    }, async () => {
      await expect(executePrivateProbe<boolean>(fakePage(), 'group.property.set', {
        groupId: 'group@g.us',
        propertyName: 'membership_approval_mode',
        propertyValue: true
      })).resolves.toBe(false);
    });
  });

  it('sets community member and group creation permissions through explicit probes', async () => {
    const chat = { id: 'community@g.us' };
    const getChat = vi.fn(async () => chat);
    const setGroupProperty = vi.fn(async () => undefined);

    await withPageGlobals({
      WWebJS: { getChat },
      require: (moduleName: string) => {
        if (moduleName === 'WAWebSetPropertyGroupAction') {
          return { setGroupProperty };
        }
        throw new Error('missing ' + moduleName);
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'community.memberAddPermission.set')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe<boolean>(fakePage(), 'community.memberAddPermission.set', {
        communityJid: 'community@g.us',
        enabled: true
      })).resolves.toBe(true);
      await expect(executePrivateProbe<boolean>(fakePage(), 'community.groupCreatePermission.set', {
        communityJid: 'community@g.us',
        enabled: false
      })).resolves.toBe(true);
    });

    expect(getChat).toHaveBeenCalledWith('community@g.us', { getAsModel: false });
    expect(setGroupProperty).toHaveBeenNthCalledWith(1, chat, 'member_add_mode', 'all_member_add');
    expect(setGroupProperty).toHaveBeenNthCalledWith(2, chat, 'allow_non_admin_sub_group_creation', false);
  });

  it('deactivates communities through the WhatsApp community iq fallback', async () => {
    const deprecatedCastStanza = vi.fn(async () => ({ tag: 'iq', attrs: {}, content: [] }));
    const wap = {
      generateId: () => 'iq-1',
      wap: (tag: string, attrs: Record<string, unknown>, content: unknown[] = []) => ({ tag, attrs, content })
    };

    await withPageGlobals({
      require: (moduleName: string) => {
        if (moduleName === 'WAWap') return wap;
        if (moduleName === 'WADeprecatedSendIq') return { deprecatedCastStanza };
        throw new Error('missing ' + moduleName);
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'community.deactivate')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe(fakePage(), 'community.deactivate', {
        communityJid: 'community@g.us'
      })).resolves.toBeNull();
    });

    expect(deprecatedCastStanza).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: { id: 'iq-1', to: '@g.us', type: 'set', xmlns: 'w:g2' },
      content: [{
        tag: 'leave',
        attrs: {},
        content: [{ tag: 'community', attrs: { id: 'community@g.us' }, content: [] }]
      }]
    });
  });

  it('creates groups through the private create-group probe', async () => {
    const createWid = (wid: string) => {
      const [user, server] = wid.split('@');
      return { _serialized: wid, user, server };
    };
    const createGroup = vi.fn(async (options: Record<string, unknown>, participants: Array<{ phoneNumber: unknown }>) => ({
      wid: createWid('created@g.us'),
      subject: String(options.title),
      participants: participants.map((participant) => ({
        wid: participant.phoneNumber,
        type: 'participant'
      }))
    }));
    const queryWidExists = vi.fn(async (wid: unknown) => ({ wid }));

    await withPageGlobals({
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebWidFactory':
            return { createWid };
          case 'WAWebQueryExistsJob':
            return { queryWidExists };
          case 'WAWebGroupCreateJob':
            return { createGroup };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'group.create')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe(fakePage(), 'group.create', {
        title: 'Launch Crew',
        participantWids: ['user@c.us'],
        options: { isRestrict: true }
      })).resolves.toMatchObject({
        chatId: 'created@g.us',
        title: 'Launch Crew',
        participants: {
          'user@c.us': {
            statusCode: 200,
            isInviteV4Sent: false
          }
        }
      });
    });

    expect(createGroup).toHaveBeenCalledWith(expect.objectContaining({
      addressingModeOverride: 'pn',
      restrict: false,
      title: 'Launch Crew'
    }), [{ phoneNumber: createWid('user@c.us') }]);
  });

  it('formats WhatsApp server status codes from private probes', () => {
    expect(formatSerializedPrivateProbeError({
      name: 'ServerStatusCodeError',
      message: 'account_reachout_restricted',
      string: 'ServerStatusCodeError: account_reachout_restricted',
      statusCode: 463
    })).toBe('WhatsApp rejected private probe request: account_reachout_restricted (463).');
    expect(formatSerializedPrivateProbeError({
      name: 'ServerStatusCodeError',
      message: 'rate-overlimit',
      string: 'ServerStatusCodeError: rate-overlimit',
      statusCode: 429
    })).toBe('WhatsApp rejected private probe request: rate-overlimit (429). Wait before trying again.');
  });

  it('detects the group history bundle sender modules', async () => {
    await withPageGlobals({
      require: historyBundleRequire()
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'group.historyBundle.check')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(detectPrivateProbe(fakePage(), 'group.historyBundle.send')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(detectPrivateProbe(fakePage(), 'group.historyBundle.inspect')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(detectPrivateProbe(fakePage(), 'group.historyBundle.process')).resolves.toMatchObject({
        status: 'available'
      });
    });
  });

  it('inspects native group history bundles without exposing message contents', async () => {
    const validBundle = historyBundleMessage('valid-bundle');
    const invalidBundle = historyBundleMessage('invalid-bundle');
    const importedHistory = { type: 'chat', isMdHistoryMsg: true };
    await withPageGlobals({
      require: historyBundleRequire({
        messages: [validBundle, invalidBundle, importedHistory],
        isValidHistoryBundleToProcess: (_message, bundleKey) => bundleKey?._serialized === 'valid-bundle'
      })
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'group.historyBundle.inspect', {
        chatId: 'group@g.us'
      })).resolves.toMatchObject({
        chatId: 'group@g.us',
        scanned: 3,
        validBundleMessages: 1,
        invalidBundleMessages: 1,
        importedHistoryMessages: 1
      });
    });
  });

  it('processes only valid native group history bundles', async () => {
    const validBundle = historyBundleMessage('valid-bundle');
    const invalidBundle = historyBundleMessage('invalid-bundle');
    const processMessageHistoryBundle = vi.fn(async () => undefined);
    await withPageGlobals({
      require: historyBundleRequire({
        messages: [validBundle, invalidBundle],
        processMessageHistoryBundle,
        isValidHistoryBundleToProcess: (_message, bundleKey) => bundleKey?._serialized === 'valid-bundle'
      })
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'group.historyBundle.process', {
        chatId: 'group@g.us'
      })).resolves.toMatchObject({
        chatId: 'group@g.us',
        scanned: 2,
        validBundleMessages: 1,
        invalidBundleMessages: 1,
        processedBundleMessages: 1,
        failedBundleMessages: 0,
        errors: []
      });
    });

    expect(processMessageHistoryBundle).toHaveBeenCalledWith(
      validBundle,
      validBundle.groupHistoryBundleMessageKey,
      validBundle.groupHistoryBundleMetadata
    );
  });

  it('checks whether group history sending is enabled for a target', async () => {
    await withPageGlobals({
      require: historyBundleRequire({ isGroupHistorySenderEnabled: () => false })
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'group.historyBundle.check', {
        groupId: 'group@g.us'
      })).resolves.toMatchObject({
        enabled: false
      });
    });
  });

  it('requests peer chat history sync through the private probe layer', async () => {
    const sendPeerDataOperationRequest = vi.fn(async () => undefined);
    await withPageGlobals({
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebWidFactory':
            return { createWid: (wid: string) => ({ _serialized: wid }) };
          case 'WAWebCollections':
            return { Chat: { get: vi.fn(() => ({ id: 'group@g.us' })) } };
          case 'WAWebSendNonMessageDataRequest':
            return { sendPeerDataOperationRequest };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'chat.historySync.request')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe(fakePage(), 'chat.historySync.request', {
        chatId: 'group@g.us'
      })).resolves.toBe(true);
    });

    expect(sendPeerDataOperationRequest).toHaveBeenCalledWith(3, { chatId: 'group@g.us' });
  });

  it('lists loaded chats and reads recent messages directly from ChatStore', async () => {
    const oldMessage = chatStoreMessage('old-message', 'hello before');
    const recentMessage = chatStoreMessage('recent-message', 'hello now');
    const loadEarlierMsgs = vi.fn(async () => [oldMessage]);
    const chat = {
      id: { _serialized: 'alice@c.us' },
      formattedTitle: 'Alice Example',
      timestamp: 1784116800,
      msgs: {
        getModelsArray: () => [recentMessage]
      }
    };

    await withPageGlobals({
      WWebJS: {
        getMessageModel: (message: ReturnType<typeof chatStoreMessage>) => message.serialize()
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebCollections':
            return { Chat: { getModelsArray: () => [chat] } };
          case 'WAWebChatLoadMessages':
            return { loadEarlierMsgs };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'chat.list.read')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(detectPrivateProbe(fakePage(), 'chat.messages.read')).resolves.toMatchObject({
        status: 'available'
      });
      await expect(executePrivateProbe(fakePage(), 'chat.list.read')).resolves.toEqual([{
        chatId: 'alice@c.us',
        displayName: 'Alice Example',
        isGroup: false,
        lastMessageTimestamp: 1784116800
      }]);
      await expect(executePrivateProbe(fakePage(), 'chat.messages.read', {
        chatId: 'alice@c.us',
        limit: 2
      })).resolves.toEqual([
        oldMessage.serialize(),
        recentMessage.serialize()
      ]);
    });

    expect(loadEarlierMsgs).toHaveBeenCalledWith({ chat });
  });

  it('sends a group history bundle through the managed probe', async () => {
    const sendHistoryBundleAction = vi.fn(async () => undefined);
    await withPageGlobals({
      require: historyBundleRequire({ sendHistoryBundleAction })
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'group.historyBundle.send', {
        groupId: 'group@g.us',
        participantWids: ['user@c.us'],
        selectedMessageCount: '50'
      })).resolves.toMatchObject({
        selectedMessageCount: 50,
        requestedParticipantWids: ['user@c.us'],
        historyReceiverCount: 1,
        nonHistoryReceiverCount: 0
      });
    });

    expect(sendHistoryBundleAction).toHaveBeenCalledWith(
      'group@g.us',
      [{ _serialized: 'user@c.us' }],
      [],
      50,
      expect.any(Number)
    );
  });

  it('fails closed when group history sending is gated off', async () => {
    await withPageGlobals({
      require: historyBundleRequire({ isGroupHistorySenderEnabled: () => false })
    }, async () => {
      await expect(executePrivateProbe(fakePage(), 'group.historyBundle.send', {
        groupId: 'group@g.us',
        participantWids: ['user@c.us'],
        selectedMessageCount: 25
      })).rejects.toThrow('WhatsApp group-history sender is not enabled for this group.');
    });
  });

  it('sets a group member tag through the current member-label send action', async () => {
    const sendMemberLabelMsg = vi.fn(async () => ({ messageSendResult: 'OK' }));
    const chat = { id: 'group@g.us' };
    await withPageGlobals({
      WWebJS: {
        getChat: vi.fn(async () => chat)
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebSendMemberLabelAction':
            return { sendMemberLabelMsg };
          case 'WAWebSendMsgResultAction':
            return { SendMsgResult: { OK: 'OK' } };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'group.memberTag.set')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebSendMemberLabelAction.sendMemberLabelMsg.'
      });
      await expect(executePrivateProbe<boolean>(fakePage(), 'group.memberTag.set', {
        groupId: 'group@g.us',
        tag: 'Sou um bot.'
      })).resolves.toBe(true);
    });

    expect(sendMemberLabelMsg).toHaveBeenCalledWith(chat, 'Sou um bot.');
  });

  it('loads the lazy member-label chunk before setting a group member tag', async () => {
    const sendMemberLabelMsg = vi.fn(async () => ({ messageSendResult: 'OK' }));
    const chat = { id: 'group@g.us' };
    let lazyLoaded = false;
    await withPageGlobals({
      WWebJS: {
        getChat: vi.fn(async () => chat)
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'JSResourceForInteraction':
            return () => ({
              __setRef: () => ({
                load: async () => {
                  lazyLoaded = true;
                }
              })
            });
          case 'WAWebSendMemberLabelAction':
            if (!lazyLoaded) {
              throw new Error(`missing ${moduleName}`);
            }
            return { sendMemberLabelMsg };
          case 'WAWebSendMsgResultAction':
            return { SendMsgResult: { OK: 'OK' } };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(detectPrivateProbe(fakePage(), 'group.memberTag.set')).resolves.toMatchObject({
        status: 'available',
        detail: 'Using WAWebSendMemberLabelAction.sendMemberLabelMsg.'
      });
      await expect(executePrivateProbe<boolean>(fakePage(), 'group.memberTag.set', {
        groupId: 'group@g.us',
        tag: 'Sou um bot.'
      })).resolves.toBe(true);
    });

    expect(lazyLoaded).toBe(true);
    expect(sendMemberLabelMsg).toHaveBeenCalledWith(chat, 'Sou um bot.');
  });

  it('reports WhatsApp member-label send rejections with the ack code', async () => {
    await withPageGlobals({
      WWebJS: {
        getChat: vi.fn(async () => ({ id: 'group@g.us' }))
      },
      require: (moduleName: string) => {
        switch (moduleName) {
          case 'WAWebSendMemberLabelAction':
            return { sendMemberLabelMsg: vi.fn(async () => ({ messageSendResult: 'ERROR_UNKNOWN', ackErrorCode: 420 })) };
          case 'WAWebSendMsgResultAction':
            return { SendMsgResult: { OK: 'OK' } };
          default:
            throw new Error(`missing ${moduleName}`);
        }
      }
    }, async () => {
      await expect(executePrivateProbe<boolean>(fakePage(), 'group.memberTag.set', {
        groupId: 'group@g.us',
        tag: 'Sou um bot.'
      })).rejects.toThrow('WhatsApp rejected member tag update: ERROR_UNKNOWN (ack 420).');
    });
  });

  it('keeps raw Puppeteer page evaluation inside the private probe layer', () => {
    const offenders = sourceFiles(join(process.cwd(), 'src/platform/transport'))
      .filter((filePath) => !filePath.includes('/privateProbes/'))
      .flatMap((filePath) => {
        const source = readFileSync(filePath, 'utf8');
        return /(?:pupPage|page|client\.pupPage)\.evaluate\s*\(/.test(source)
          ? [relative(process.cwd(), filePath)]
          : [];
      });

    expect(offenders).toEqual([]);
  });
});

function fakePage(): PrivateProbePage {
  return {
    evaluate: async <T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> =>
      pageFunction(...args)
  };
}

function serializingPage(): PrivateProbePage {
  return {
    evaluate: async <T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> => {
      const runner = (0, eval)(`(${pageFunction.toString()})`) as (...args: any[]) => T | Promise<T>;
      return runner(...args);
    }
  };
}

function historyBundleRequire(overrides: {
  sendHistoryBundleAction?: ReturnType<typeof vi.fn> | undefined;
  isGroupHistorySenderEnabled?: ((groupWid: unknown) => boolean) | undefined;
  messages?: unknown[] | undefined;
  processMessageHistoryBundle?: ReturnType<typeof vi.fn> | undefined;
  isValidHistoryBundleToProcess?: ((message: any, bundleKey: any) => boolean) | undefined;
} = {}) {
  return (moduleName: string) => {
    switch (moduleName) {
      case 'WAWebWidFactory':
        return {
          createWid: (wid: string) => ({ _serialized: wid }),
          asGroupWidOrThrow: (wid: unknown) => wid
        };
      case 'WAWebWidToJid':
        return {
          widToGroupJid: (wid: { _serialized?: string }) => wid._serialized
        };
      case 'WAWebGroupHistoryGating':
        return {
          isGroupHistorySenderEnabled: overrides.isGroupHistorySenderEnabled ?? (() => true)
        };
      case 'WAWebGroupHistoryRestrictionHelper':
        return {
          filterParticipants: (participants: unknown[]) => ({
            historyReceivers: participants,
            nonHistoryReceivers: []
          })
        };
      case 'WAWebSendHistoryBundleAction':
        return {
          sendHistoryBundleAction: overrides.sendHistoryBundleAction ?? vi.fn(async () => undefined)
        };
      case 'WAWebCollections':
        return {
          Chat: {
            get: vi.fn(() => ({
              id: 'group@g.us',
              msgs: {
                getModelsArray: () => overrides.messages ?? []
              }
            })),
            find: vi.fn(async () => ({
              id: 'group@g.us',
              msgs: {
                getModelsArray: () => overrides.messages ?? []
              }
            }))
          },
          Msg: {
            _models: overrides.messages ?? []
          }
        };
      case 'WAWebMsgGetters':
        return {
          getIsMdHistoryMsg: (message: any) => message.isMdHistoryMsg,
          getGroupHistoryBundleMessageKey: (message: any) => message.groupHistoryBundleMessageKey ?? message.groupHistoryIndividualMessageInfo?.bundleMessageKey,
          getGroupHistoryBundleMetadata: (message: any) => message.groupHistoryBundleMetadata,
          getGroupHistoryIndividualMessageInfo: (message: any) => message.groupHistoryIndividualMessageInfo
        };
      case 'WAWebGroupHistoryUtils':
        return {
          isValidHistoryBundleToProcess: overrides.isValidHistoryBundleToProcess ?? ((_message: any, bundleKey: any) => Boolean(bundleKey))
        };
      case 'WAWebGroupHistoryBundleProcessor':
        return {
          processMessageHistoryBundle: overrides.processMessageHistoryBundle ?? vi.fn(async () => undefined)
        };
      default:
        throw new Error(`missing ${moduleName}`);
    }
  };
}

function historyBundleMessage(bundleId: string) {
  return {
    type: 'protocol',
    id: {
      fromMe: false,
      remote: {
        _serialized: 'group@g.us',
        isGroup: () => true
      }
    },
    groupHistoryBundleMessageKey: { _serialized: bundleId },
    groupHistoryBundleMetadata: {
      historyReceivers: ['bot@c.us']
    }
  };
}

function chatStoreMessage(id: string, body: string) {
  const serialized = {
    id: {
      id,
      fromMe: false,
      remote: { _serialized: 'alice@c.us' }
    },
    from: 'alice@c.us',
    to: 'owner@c.us',
    fromMe: false,
    timestamp: 1784116800,
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentionedIds: []
  };
  return {
    ...serialized,
    t: serialized.timestamp,
    serialize: () => serialized
  };
}

async function withPageGlobals(globals: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const runtime = globalThis as Record<string, unknown>;
  const hadKey = new Map<string, boolean>();
  const previousValue = new Map<string, unknown>();

  for (const [key, value] of Object.entries(globals)) {
    hadKey.set(key, Object.prototype.hasOwnProperty.call(runtime, key));
    previousValue.set(key, runtime[key]);
    runtime[key] = value;
  }

  try {
    await run();
  } finally {
    for (const key of Object.keys(globals)) {
      if (hadKey.get(key)) {
        runtime[key] = previousValue.get(key);
      } else {
        delete runtime[key];
      }
    }
  }
}

function sourceFiles(root: string): string[] {
  return readdirSync(root).flatMap((entry) => {
    const filePath = join(root, entry);
    const stat = statSync(filePath);
    if (stat.isDirectory()) {
      return sourceFiles(filePath);
    }
    return filePath.endsWith('.ts') ? [filePath] : [];
  });
}
