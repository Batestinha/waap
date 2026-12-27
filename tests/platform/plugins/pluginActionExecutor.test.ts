import { MemoryActionIntents } from '../../../src/platform/pluginRuntime/runtime/actionIntents';
import { describe, expect, it, vi } from 'vitest';
import { IdentityAddressTestDouble, identityAddressResolution } from '../../identityAddressTestDouble';
import { z } from 'zod';
import { EnrollmentStatus, ManagementMode, OutboxDeliveryClass } from '@prisma/client';
import { AssistantCancelledError } from '../../../src/platform/nlAssistant/cancellation';
import { armDismantleJoinRefusal } from '../../../src/platform/governance/groups/dismantleJoinRefusal';
import { PluginActionExecutor } from '../../../src/platform/pluginRuntime/runtime/pluginActionExecutor';
import type { PluginManifest } from '../../../src/platform/pluginRuntime/manifest';
import { MockTransportAdapter, type GroupCapabilities } from '../../support/transportTypes';
import { TransportRateLimitError } from '../../../src/platform/transport/transportErrors';
import { botSendOriginForPlugin, currentBotSendOrigin, withBotSendOrigin } from '../../../src/platform/delivery/sendOrigin';

describe('PluginActionExecutor', () => {
  it('refuses a group administration assistant approval while dismantle is locking joins', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    const release = armDismantleJoinRefusal('group@g.us');
    await executor.execute({
      ...baseInput(['group.approveMembershipRequest']),
      action: {
        type: 'group.approveMembershipRequest',
        groupWid: 'group@g.us',
        userWid: 'pending@c.us',
        reason: 'community-admin:auto-approve'
      }
    });
    release();
    await executor.execute({
      ...baseInput(['group.approveMembershipRequest']),
      action: {
        type: 'group.approveMembershipRequest',
        groupWid: 'group@g.us',
        userWid: 'pending@c.us',
        reason: 'community-admin:auto-approve'
      }
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'rejectMembershipRequest',
      'approveMembershipRequest'
    ]);
  });

  it('rejects blank text actions without invoking transport', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    await executor.execute({ ...baseInput([]), action: { type: 'message.sendText', chatId: 'admin@c.us', text: '  \n ' } });
    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed', metadataJson: expect.objectContaining({ reason: expect.stringContaining('non-blank') })
    }));
  });

  it('queues a blank text action when it names a configured message slot', async () => {
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const executor = executorFor({ audit: auditMock(), outbox });
    const key = 'test.plugin.attachment-only';
    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: { type: 'message.sendText', chatId: 'group@g.us', text: '', messageSlot: { key } }
    });
    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      payload: { kind: 'text', text: '', messageSlot: { key, unitId: 'scope-1' } }
    }));
  });

  it('routes group subject mutations through managed metadata synchronization', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const groups = groupsMock();
    const executor = executorFor({ transport, audit, groups });

    await executor.execute({
      ...baseInput(['group.setSubject']),
      action: {
        type: 'group.setSubject',
        groupWid: 'group@g.us',
        subject: 'Updated group',
        reason: 'event edited'
      }
    });

    expect(groups.setGroupSubject).toHaveBeenCalledWith('group@g.us', 'Updated group', transport);
  });

  it('attributes the messages its actions send to that plugin, whoever asked, also through the outbox', async () => {
    const transport = new MockTransportAdapter();
    const seen: unknown[] = [];
    const sendText = transport.sendText.bind(transport);
    transport.sendText = (async (...args: Parameters<MockTransportAdapter['sendText']>) => {
      seen.push(currentBotSendOrigin());
      return sendText(...args);
    }) as MockTransportAdapter['sendText'];
    const outbox = { enqueue: vi.fn(async () => { seen.push(currentBotSendOrigin()); return 'outbox-1'; }) };
    const executor = executorFor({ transport, audit: auditMock(), outbox });

    await withBotSendOrigin(botSendOriginForPlugin('official.nl-assistant'), () => executor.executeMany({
      ...baseInput([]),
      actions: [
        { type: 'message.sendText', chatId: 'group@g.us', text: 'hello' },
        { type: 'message.sendText', chatId: 'group@g.us', text: '', messageSlot: { key: 'test.plugin.slot' } }
      ]
    }));

    expect(seen).toEqual([
      { kind: 'plugin', pluginId: 'test.plugin' },
      { kind: 'plugin', pluginId: 'test.plugin' }
    ]);
    expect(currentBotSendOrigin()).toBeUndefined();
  });

  it('returns each action\'s outcome in order so a caller can tell what failed', async () => {
    const transport = new MockTransportAdapter();
    let calls = 0;
    const sendText = transport.sendText.bind(transport);
    transport.sendText = (async (...args: Parameters<MockTransportAdapter['sendText']>) => {
      calls += 1;
      if (calls === 2) throw new Error('not-acceptable');
      return sendText(...args);
    }) as MockTransportAdapter['sendText'];
    const executor = executorFor({ transport, audit: auditMock() });
    const outcomes = await executor.executeMany({ ...baseInput([]), actions: [
      { type: 'message.sendText', chatId: 'group@g.us', text: 'one' },
      { type: 'message.sendText', chatId: 'group@g.us', text: 'two' },
      { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'x@c.us', reason: 'test' },
      { type: 'not.an.action' } as never
    ] });
    expect(outcomes.map((outcome) => [outcome.type, outcome.status])).toEqual([
      ['message.sendText', 'executed'],
      ['message.sendText', 'failed'],
      ['group.removeParticipant', 'rejected'],
      ['not.an.action', 'rejected']
    ]);
    expect(outcomes[1]?.reason).toContain('not-acceptable');
    expect(outcomes[2]?.reason).toContain('not declared');
  });

  it('keeps a scheduled cause of the same plugin and takes the source message as the trigger', async () => {
    const transport = new MockTransportAdapter();
    const seen: unknown[] = [];
    const sendText = transport.sendText.bind(transport);
    transport.sendText = (async (...args: Parameters<MockTransportAdapter['sendText']>) => {
      seen.push(currentBotSendOrigin());
      return sendText(...args);
    }) as MockTransportAdapter['sendText'];
    const executor = executorFor({ transport, audit: auditMock() });
    const action = { type: 'message.sendText' as const, chatId: 'group@g.us', text: 'hello' };

    await withBotSendOrigin(botSendOriginForPlugin('test.plugin', { scheduled: true }), () =>
      executor.executeMany({ ...baseInput([]), actions: [action] }));
    await withBotSendOrigin(botSendOriginForPlugin('other.plugin', { scheduled: true }), () =>
      executor.executeMany({ ...baseInput([]), actions: [action] }));
    await executor.executeMany({ ...baseInput([]), sourceMessage: { id: 'false_group@g.us_3EB0CMD_member@lid' } as never, actions: [action] });

    expect(seen).toEqual([
      { kind: 'plugin', pluginId: 'test.plugin', scheduled: true },
      { kind: 'plugin', pluginId: 'test.plugin' },
      { kind: 'plugin', pluginId: 'test.plugin', triggerMessageId: 'false_group@g.us_3EB0CMD_member@lid' }
    ]);
  });

  it('attributes plugin action audits to the authoritative actor identity', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      actorIdentityId: 'identity-actor',
      action: { type: 'message.sendText', chatId: 'group@g.us', text: 'hello' }
    });

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-actor',
      action: 'plugin.action.executed'
    }));
  });

  it('refuses writes after the source group loses coverage, including assistant sends', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit, covered: false });
    for (const pluginId of ['test.plugin', 'official.nl-assistant']) {
      const [outcome] = await executor.executeMany({ ...baseInput([]), pluginId, managementMode: 'MANAGE',
        actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'reply' }] });
      expect(outcome).toMatchObject({ status: 'rejected' });
    }
    expect(transport.sentMessages).toHaveLength(0);
  });

  it('runs a declared action in a covered group despite the old advisory mode', async () => {
    const transport = new MockTransportAdapter();
    const executor = executorFor({ transport, audit: auditMock() });
    const [outcome] = await executor.executeMany({ ...baseInput([]), managementMode: 'OBSERVE',
      actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'reply' }] });
    expect(outcome).toMatchObject({ status: 'executed' });
  });

  it('executes declared contact address-book saves in MANAGE mode', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['contact.saveToAddressBook']),
      action: {
        type: 'contact.saveToAddressBook',
        wid: 'new@c.us',
        contactName: 'New Person (Escalada)',
        sourceGroupWid: 'group@g.us',
        reason: 'test.plugin'
      }
    });

    await expect(transport.getKnownContacts()).resolves.toContainEqual({
      wid: 'new@c.us',
      displayName: 'New Person (Escalada)'
    });
    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'saveContactToAddressBook',
        chatId: 'new@c.us',
        payload: {
          wid: 'new@c.us',
          contactName: 'New Person (Escalada)'
        }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed'
    }));
  });

  it('rejects undeclared contact address-book saves', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      action: {
        type: 'contact.saveToAddressBook',
        wid: 'new@c.us',
        contactName: 'New Person (Escalada)',
        reason: 'test.plugin'
      }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: {
        reason: 'Dangerous action contact.saveToAddressBook is not declared in plugin manifest'
      }
    }));
  });

  it('passes generic private delivery fallback through text actions', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendText',
        chatId: '100000000000001@lid',
        text: 'Started.',
        privateDeliveryFallback: {
          chatId: 'group@g.us',
          mentionedWids: ['351900000001@c.us']
        }
      }
    });

    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'text',
        chatId: '100000000000001@lid',
        payload: {
          text: 'Started.',
          options: {
            privateDeliveryFallback: {
              chatId: 'group@g.us',
              mentionedWids: ['351900000001@c.us']
            }
          }
        }
      }
    ]);
  });

  it('quotes the member message for actions of an assistant-run command, not the synthetic command id', async () => {
    const transport = new MockTransportAdapter();
    const executor = executorFor({ transport, audit: auditMock() });
    const sourceId = 'false_group@g.us_3EB0DFC36DED5152635961_user@lid';

    await executor.executeMany({
      ...baseInput([]),
      managementMode: 'ASSIST',
      sourceMessage: {
        id: `${sourceId}:assistant-command:poll:create`,
        chatId: 'group@g.us',
        authorWid: 'user@c.us',
        senderWid: 'user@c.us',
        fromMe: false,
        timestamp: new Date('2026-07-14T00:00:00.000Z'),
        type: 'chat',
        body: '/poll create',
        hasMedia: false,
        links: [],
        mentions: [],
        context: 'group'
      },
      sourceMessageId: sourceId,
      actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'Poll ready' }]
    });

    expect(transport.sentMessages).toMatchObject([{
      kind: 'text',
      chatId: 'group@g.us',
      payload: {
        text: 'Poll ready',
        options: {
          quotePolicy: { mode: 'required', messageId: sourceId, sourceChatId: 'group@g.us', reason: 'same-group-plugin-action' },
          quotedMessageId: sourceId
        }
      }
    }]);
  });

  it('quotes command-sourced group text actions and their private fallback', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.executeMany({
      ...baseInput([]),
      managementMode: 'ASSIST',
      sourceMessage: {
        id: 'command-message-1',
        chatId: 'group@g.us',
        authorWid: 'user@c.us',
        senderWid: 'user@c.us',
        fromMe: false,
        timestamp: new Date('2026-07-14T00:00:00.000Z'),
        type: 'chat',
        body: '/insights',
        hasMedia: false,
        links: [],
        mentions: [],
        context: 'group'
      },
      actions: [
        {
          type: 'message.sendText',
          chatId: 'group@g.us',
          text: 'Group report',
          quotePolicy: { mode: 'none', reason: 'plugin-requested-unquoted-send' }
        },
        {
          type: 'message.sendText',
          chatId: 'user@c.us',
          text: 'Private follow-up',
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['user@c.us']
          }
        }
      ]
    });

    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'text',
        chatId: 'group@g.us',
        payload: {
          text: 'Group report',
          options: {
            quotePolicy: {
              mode: 'required',
              messageId: 'command-message-1',
              sourceChatId: 'group@g.us',
              reason: 'same-group-plugin-action'
            },
            quotedMessageId: 'command-message-1'
          }
        }
      },
      {
        kind: 'text',
        chatId: 'user@c.us',
        payload: {
          text: 'Private follow-up',
          options: {
            privateDeliveryFallback: {
              chatId: 'group@g.us',
              mentionedWids: ['user@c.us'],
              quotePolicy: {
                mode: 'required',
                messageId: 'command-message-1',
                sourceChatId: 'group@g.us',
                reason: 'same-group-plugin-fallback'
              },
              quotedMessageId: 'command-message-1'
            }
          }
        }
      }
    ]);
  });

  it('allows poll and scheduled event sends in ASSIST mode', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: { type: 'message.sendPoll', chatId: 'group@g.us', question: 'Lunch?', options: ['Tacos', 'Pizza'] }
    });
    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendScheduledEvent',
        chatId: 'group@g.us',
        event: {
          title: 'Town hall',
          startsAt: new Date('2026-07-01T18:00:00.000Z'),
          timezone: 'Europe/Lisbon'
        }
      }
    });

    expect(transport.sentMessages).toMatchObject([
      { kind: 'poll', chatId: 'group@g.us' },
      { kind: 'scheduledEvent', chatId: 'group@g.us' }
    ]);
  });

  it('sends document actions directly and audits file metadata only', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit, queue, outbox });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendDocument',
        chatId: 'user@c.us',
        file: {
          filename: 'archive.html',
          mimeType: 'text/html; charset=utf-8',
          buffer: Buffer.from('<html>archive</html>')
        }
      }
    });

    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([
      {
        chatId: 'user@c.us',
        kind: 'document',
        payload: { filename: 'archive.html', mimeType: 'text/html; charset=utf-8' }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed',
      targetJson: expect.objectContaining({
        action: {
          type: 'message.sendDocument',
          chatId: 'user@c.us',
          file: {
            filename: 'archive.html',
            mimeType: 'text/html; charset=utf-8',
            sizeBytes: 20,
            hasPath: false
          }
        }
      })
    }));
  });

  it('uses the authoritative private delivery address for transport sends and audit', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const identityAddresses = {
      resolveStableIdentity: vi.fn(async () => ({
        originalWid: '10000000000027@lid',
        deliveryChatId: '10000000000027@lid',
        canonicalWid: '351999000104@c.us',
        mentionWid: '351999000104@c.us',
        addressBookWid: '351999000104@c.us',
        phoneWids: ['351999000104@c.us'],
        lidWids: ['10000000000027@lid'],
        aliases: ['351999000104@c.us', '10000000000027@lid'],
        dedupeKey: 'identity:ivo-id',
        identityId: 'ivo-id'
      }))
    };
    const executor = executorFor({ transport, audit, identityAddresses });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendDocument',
        chatId: '10000000000027@lid',
        requiredRemoteChatId: '10000000000027@lid',
        file: {
          filename: 'archive.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF')
        }
      }
    });

    expect(transport.sentMessages).toEqual([
      {
        chatId: '10000000000027@lid',
        kind: 'document',
        payload: {
          filename: 'archive.pdf',
          mimeType: 'application/pdf',
          options: { requiredRemoteChatId: '10000000000027@lid' }
        }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed',
      targetJson: expect.objectContaining({
        action: expect.objectContaining({
          type: 'message.sendDocument',
          chatId: '10000000000027@lid',
          requiredRemoteChatId: '10000000000027@lid'
        }),
        recipientResolution: {
          originalChatId: '10000000000027@lid',
          resolvedChatId: '10000000000027@lid',
          canonicalWid: '351999000104@c.us',
          identityId: 'ivo-id'
        }
      })
    }));
  });

  it('sends media actions directly and audits file metadata only', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit, queue, outbox });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendMedia',
        chatId: 'group@g.us',
        caption: 'New album Praia added to topomare.de by Bruno',
        waitUntilMsgSent: true,
        file: {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          buffer: Buffer.from('photo')
        }
      }
    });

    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([
      {
        chatId: 'group@g.us',
        kind: 'media',
        payload: {
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
          options: {
            caption: 'New album Praia added to topomare.de by Bruno',
            waitUntilMsgSent: true
          }
        }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed',
      targetJson: expect.objectContaining({
        action: {
          type: 'message.sendMedia',
          chatId: 'group@g.us',
          caption: 'New album Praia added to topomare.de by Bruno',
          file: {
            filename: 'photo.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 5,
            hasPath: false
          }
        }
      })
    }));
  });

  it('sends sticker actions as native stickers in ASSIST mode and audits file metadata only', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendSticker',
        chatId: 'subscriber@c.us',
        idempotencyKey: 'sticker:abc',
        file: { filename: 'abc.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFFwebp') }
      }
    });

    expect(transport.sentMessages).toEqual([{
      chatId: 'subscriber@c.us',
      kind: 'media',
      payload: { filename: 'abc.webp', mimeType: 'image/webp', options: { sticker: true, idempotencyKey: 'sticker:abc' } }
    }]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed',
      targetJson: expect.objectContaining({
        actionType: 'message.sendSticker',
        action: {
          type: 'message.sendSticker',
          chatId: 'subscriber@c.us',
          file: { filename: 'abc.webp', mimeType: 'image/webp', sizeBytes: 8, hasPath: false }
        }
      })
    }));
  });

  it('sends sticker packs in ASSIST mode and audits pack metadata without sticker bytes', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    const sticker = (name: string) => ({ file: { filename: name, mimeType: 'image/webp', buffer: Buffer.from('RIFFwebp') } });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendStickerPack',
        chatId: 'subscriber@c.us',
        idempotencyKey: 'pack:1',
        pack: { id: 'delivery-1-0', name: 'Sticker Thief', stickers: [sticker('a.webp'), sticker('b.webp')] }
      }
    });

    expect(transport.sentMessages).toEqual([{
      chatId: 'subscriber@c.us',
      kind: 'sticker-pack',
      payload: { id: 'delivery-1-0', name: 'Sticker Thief', stickers: ['a.webp', 'b.webp'], options: { idempotencyKey: 'pack:1' } }
    }]);
    const executed = audit.record.mock.calls.find(([entry]) => entry.action === 'plugin.action.executed')?.[0];
    expect(executed?.targetJson).toMatchObject({
      actionType: 'message.sendStickerPack',
      action: { type: 'message.sendStickerPack', chatId: 'subscriber@c.us', pack: { id: 'delivery-1-0', name: 'Sticker Thief', stickerCount: 2, sizeBytes: 16 } }
    });
    expect(JSON.stringify(executed?.targetJson)).not.toContain('RIFFwebp');
  });

  it('sends contact cards and audits how many, never the numbers', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: { type: 'message.sendContacts', chatId: 'subscriber@c.us', idempotencyKey: 'contacts:1', quotedMessageId: 'asked',
        contacts: [{ name: 'Gym desk', phones: ['+351 210 000 000'] }] }
    });
    expect(transport.sentMessages).toEqual([{ chatId: 'subscriber@c.us', kind: 'contacts',
      payload: { names: ['Gym desk'], options: { idempotencyKey: 'contacts:1', quotedMessageId: 'asked' } } }]);
    const executed = audit.record.mock.calls.find(([entry]) => entry.action === 'plugin.action.executed')?.[0];
    expect(executed?.targetJson).toMatchObject({ actionType: 'message.sendContacts', action: { contactCount: 1 } });
    expect(JSON.stringify(executed?.targetJson)).not.toContain('210');
  });

  it('fails contact card actions clearly when the transport cannot send them', async () => {
    const transport = new MockTransportAdapter();
    (transport as { sendContacts?: unknown }).sendContacts = undefined;
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: { type: 'message.sendContacts', chatId: 'a@c.us', contacts: [{ name: 'Gym desk', phones: ['+351 210 000 000'] }] }
    });
    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed', metadataJson: expect.objectContaining({ reason: expect.stringContaining('cannot send contact cards') })
    }));
  });

  it('fails sticker pack actions clearly when the transport cannot send packs', async () => {
    const transport = new MockTransportAdapter();
    (transport as { sendStickerPack?: unknown }).sendStickerPack = undefined;
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: { type: 'message.sendStickerPack', chatId: 'a@c.us', pack: { id: 'p', name: 'n', stickers: [{ file: { filename: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('x') } }] } }
    });
    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed', metadataJson: expect.objectContaining({ reason: expect.stringContaining('cannot send sticker packs') })
    }));
  });

  it('rejects sticker sends outside coverage without invoking transport', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit, covered: false });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'OBSERVE',
      action: {
        type: 'message.sendSticker',
        chatId: 'group@g.us',
        file: { filename: 'abc.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFFwebp') }
      }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected' }));
  });

  it('executes declared message pin actions in MANAGE mode', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['message.pin', 'message.unpin']),
      managementMode: 'MANAGE',
      action: { type: 'message.pin', messageId: 'msg-1', durationSeconds: 604800, reason: 'member requested pin' }
    });
    await executor.execute({
      ...baseInput(['message.pin', 'message.unpin']),
      managementMode: 'MANAGE',
      action: { type: 'message.unpin', messageId: 'msg-1', reason: 'member requested unpin' }
    });

    expect(transport.sentMessages).toMatchObject([
      { kind: 'pinMessage', payload: { messageId: 'msg-1', durationSeconds: 604800 } },
      { kind: 'unpinMessage', payload: { messageId: 'msg-1' } }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.executed'
    }));
  });

  it('rejects group message sends when the bot cannot send', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, {
      ...capabilities(),
      canSend: false
    });
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: { type: 'message.sendPoll', chatId: 'group@g.us', question: 'Lunch?', options: ['Tacos', 'Pizza'] }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: 'Bot capability missing: canSend' }
    }));
  });

  it('queues outbox-backed group text when live capability lookup fails', async () => {
    class CapabilityErrorTransport extends MockTransportAdapter {
      override async getGroupCapabilities(): Promise<GroupCapabilities> {
        throw new Error('capability unavailable');
      }
    }
    const transport = new CapabilityErrorTransport();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const audit = auditMock();
    const executor = executorFor({ transport, audit, queue, outbox });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: {
        type: 'message.sendText',
        chatId: 'group@g.us',
        text: 'assistant answer',
        idempotencyKey: 'album-announcement:announcement-1:file:0'
      }
    });

    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      dedupeKey: 'plugin:test.plugin:scope-1:album-announcement:announcement-1:file:0',
      chatId: 'group@g.us',
      deliveryClass: OutboxDeliveryClass.BACKGROUND,
      payload: {
        kind: 'text',
        text: 'assistant answer',
        idempotencyKey: 'album-announcement:announcement-1:file:0'
      }
    }));
    expect(queue.add).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.failed' }));
  });

  it('tags synchronous command-triggered outbox actions as interactive', async () => {
    class CapabilityErrorTransport extends MockTransportAdapter {
      override async getGroupCapabilities(): Promise<GroupCapabilities> {
        throw new Error('capability unavailable');
      }
    }
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const executor = executorFor({
      transport: new CapabilityErrorTransport(),
      audit: auditMock(),
      outbox
    });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      action: {
        type: 'message.sendText',
        chatId: 'group@g.us',
        text: 'command action'
      }
    });

    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      deliveryClass: OutboxDeliveryClass.INTERACTIVE,
      payload: { kind: 'text', text: 'command action' }
    }));
  });

  it('audits direct group send capability lookup failures without failing the hook', async () => {
    class CapabilityErrorTransport extends MockTransportAdapter {
      override async getGroupCapabilities(): Promise<GroupCapabilities> {
        throw new Error('capability unavailable');
      }
    }
    const transport = new CapabilityErrorTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await expect(executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: { type: 'message.sendText', chatId: 'group@g.us', text: 'assistant answer' }
    })).resolves.toBeUndefined();

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'capability unavailable' }
    }));
  });

  it('sends assistant text directly when outbound message capture needs the send result', async () => {
    const transport = new MockTransportAdapter('100000000000021:42@lid');
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const audit = auditMock();
    const afterMessageSend = vi.fn().mockResolvedValue(undefined);
    const executor = executorFor({ transport, audit, queue, outbox, afterMessageSend });

    await executor.execute({
      ...baseInput([]),
      pluginId: 'official.nl-assistant',
      managementMode: 'ASSIST',
      sourceMessage: {
        id: 'false_group@g.us_3EB0USER_admin@c.us',
        chatId: 'group@g.us',
        authorWid: 'admin@c.us',
        senderWid: 'admin@c.us',
        fromMe: false,
        timestamp: new Date('2026-07-29T00:44:41.000Z'),
        type: 'chat',
        body: '@bot help Simão',
        hasMedia: false,
        links: [],
        mentions: [],
        context: 'group'
      },
      action: {
        type: 'message.sendText',
        chatId: 'group@g.us',
        quotedMessageId: 'false_group@g.us_3EB0USER_admin@c.us',
        text: 'assistant answer'
      }
    });

    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(transport.sentMessages).toMatchObject([
      { kind: 'text', chatId: 'group@g.us', payload: { text: 'assistant answer' } }
    ]);
    expect(afterMessageSend).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'official.nl-assistant',
      unitId: 'scope-1',
      action: expect.objectContaining({
        type: 'message.sendText',
        text: 'assistant answer'
      }),
      result: expect.objectContaining({
        messageId: expect.stringContaining('true_group@g.us_mock-text-1_100000000000021@lid')
      }),
      sourceMessage: expect.objectContaining({ id: 'false_group@g.us_3EB0USER_admin@c.us' })
    }));
  });

  it('queues poll and scheduled event sends through the outbox when available', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const audit = auditMock();
    const executor = executorFor({ audit, queue, outbox });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: {
        type: 'message.sendPoll',
        chatId: 'group@g.us',
        question: 'Lunch?',
        options: ['Tacos', 'Pizza'],
        allowMultipleAnswers: true
      }
    });
    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: {
        type: 'message.sendScheduledEvent',
        chatId: 'group@g.us',
        event: {
          title: 'Town hall',
          startsAt: new Date('2026-07-01T18:00:00.000Z'),
          timezone: 'Europe/Lisbon'
        }
      }
    });

    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      deliveryClass: OutboxDeliveryClass.BACKGROUND,
      payload: {
        kind: 'poll',
        question: 'Lunch?',
        options: ['Tacos', 'Pizza'],
        allowMultipleAnswers: true
      }
    }));
    expect(outbox.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'group@g.us',
      deliveryClass: OutboxDeliveryClass.BACKGROUND,
      payload: {
        kind: 'scheduled-event',
        event: {
          title: 'Town hall',
          startsAt: '2026-07-01T18:00:00.000Z',
          timezone: 'Europe/Lisbon'
        }
      }
    }));
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('executes declared dangerous actions in MANAGE mode when capabilities permit', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toMatchObject([
      { kind: 'removeParticipant', chatId: 'group@g.us', payload: { participantWid: 'user@c.us' } }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  describe('actions the pace refuses (user 12-09: "currently actions are just lost")', () => {
    const paced = (retryAt: Date) => new TransportRateLimitError({ providerId: 'transport-governor', method: 'removeParticipant',
      source: 'local_cooldown', outcome: 'not_attempted', retryAt });
    const removal = { type: 'group.removeParticipant' as const, groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' };

    it('waits in the job queue until the pace allows them, instead of failing', async () => {
      const transport = new MockTransportAdapter();
      const retryAt = new Date(Date.now() + 40_000);
      vi.spyOn(transport, 'removeParticipant').mockRejectedValueOnce(paced(retryAt));
      const audit = auditMock();
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const executor = executorFor({ transport, audit, queue, actionIntents: new MemoryActionIntents() });
      const [outcome] = await executor.executeMany({ ...baseInput(['group.removeParticipant']), managementMode: 'MANAGE', actions: [removal] });
      expect(outcome).toMatchObject({ type: 'group.removeParticipant', status: 'deferred', reason: expect.stringContaining('held by the account’s pace') });
      expect(queue.add).toHaveBeenCalledWith('plugin.deferredAction', expect.objectContaining({
        type: 'plugin.deferredAction',
        payload: expect.objectContaining({ pluginId: 'test.plugin', unitId: 'scope-1', groupWid: 'group@g.us', action: removal, intent: expect.any(String) })
      }), expect.objectContaining({ attempts: 1 }));
      const delay = (queue.add.mock.calls[0]![2] as { delay: number }).delay;
      expect(delay).toBeGreaterThanOrEqual(39_000);
      expect(delay).toBeLessThanOrEqual(44_000);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.deferred' }));
      expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.failed' }));
    });

    it('rethrows the refusal on its own replay, so the job waits again', async () => {
      const transport = new MockTransportAdapter();
      vi.spyOn(transport, 'removeParticipant').mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const executor = executorFor({ transport, audit: auditMock(), queue });
      await expect(executor.executeMany({ ...baseInput(['group.removeParticipant']), managementMode: 'MANAGE', actions: [removal], paceRefusal: 'throw' }))
        .rejects.toBeInstanceOf(TransportRateLimitError);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('still fails what may have happened, what can\'t be replayed, and what stops its batch', async () => {
      const transport = new MockTransportAdapter();
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const executor = executorFor({ transport, audit: auditMock(), queue });
      vi.spyOn(transport, 'removeParticipant').mockRejectedValueOnce(new TransportRateLimitError({
        providerId: 'whatsmeow', method: 'removeParticipant', source: 'provider', outcome: 'unknown' }));
      const [unknown] = await executor.executeMany({ ...baseInput(['group.removeParticipant']), managementMode: 'MANAGE', actions: [removal] });
      expect(unknown).toMatchObject({ status: 'failed' });
      vi.spyOn(transport, 'sendText').mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      await expect(executor.executeMany({ ...baseInput([]), managementMode: 'MANAGE',
        actions: [{ type: 'message.sendText', chatId: 'group@g.us', text: 'Hello', abortBatchOnFailure: true }] })).rejects.toBeInstanceOf(TransportRateLimitError);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('defers nothing a later action could undo when it can\'t tell which came last', async () => {
      const transport = new MockTransportAdapter();
      vi.spyOn(transport, 'removeParticipant').mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const [outcome] = await executorFor({ transport, audit: auditMock(), queue })
        .executeMany({ ...baseInput(['group.removeParticipant']), managementMode: 'MANAGE', actions: [removal] });
      expect(outcome).toMatchObject({ status: 'failed' });
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('drops a deferred lock that an unlock overtook, so the group does not stay locked (moderation, 12-09)', async () => {
      const transport = new MockTransportAdapter();
      const intents = new MemoryActionIntents();
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const audit = auditMock();
      const executor = executorFor({ transport, audit, queue, actionIntents: intents });
      const lock = { type: 'group.lockMessages' as const, groupWid: 'group@g.us', reason: 'raid' };
      const unlock = { type: 'group.unlockMessages' as const, groupWid: 'group@g.us', reason: 'raid over' };
      const setAnnouncement = vi.spyOn(transport, 'setGroupMessagesAdminsOnly')
        .mockRejectedValueOnce(new TransportRateLimitError({ providerId: 'transport-governor', method: 'setGroupMessagesAdminsOnly',
          source: 'local_cooldown', outcome: 'not_attempted', retryAt: new Date(Date.now() + 60_000) }));
      const input = { ...baseInput(['group.lockMessages', 'group.unlockMessages']), managementMode: 'MANAGE' as const };

      const [deferred] = await executor.executeMany({ ...input, actions: [lock] });
      expect(deferred).toMatchObject({ status: 'deferred' });
      const intent = (queue.add.mock.calls[0]![1] as { payload: { intent: string } }).payload.intent;
      await executor.executeMany({ ...input, actions: [unlock] });
      const calls = setAnnouncement.mock.calls.length;

      const [replayed] = await executor.executeMany({ ...input, actions: [lock], paceRefusal: 'throw', deferredIntent: intent });
      expect(replayed).toMatchObject({ status: 'rejected', reason: expect.stringContaining('later action') });
      expect(setAnnouncement).toHaveBeenCalledTimes(calls);
    });

    it('replays a deferred action that is still the latest for its target, once', async () => {
      const transport = new MockTransportAdapter();
      const intents = new MemoryActionIntents();
      const queue = { add: vi.fn().mockResolvedValue(undefined) };
      const executor = executorFor({ transport, audit: auditMock(), queue, actionIntents: intents });
      const remove = vi.spyOn(transport, 'removeParticipant').mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      const input = { ...baseInput(['group.removeParticipant']), managementMode: 'MANAGE' as const };
      await executor.executeMany({ ...input, actions: [removal] });
      const intent = (queue.add.mock.calls[0]![1] as { payload: { intent: string } }).payload.intent;
      const [replayed] = await executor.executeMany({ ...input, actions: [removal], paceRefusal: 'throw', deferredIntent: intent });
      expect(replayed).toMatchObject({ status: 'executed' });
      expect(remove).toHaveBeenCalledTimes(2);
      // A second deferral of the same thing supersedes the first: only the newest replays.
      remove.mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      await executor.executeMany({ ...input, actions: [removal] });
      remove.mockRejectedValueOnce(paced(new Date(Date.now() + 10_000)));
      await executor.executeMany({ ...input, actions: [removal] });
      const [first, second] = queue.add.mock.calls.slice(1).map((call) => (call[1] as { payload: { intent: string } }).payload.intent);
      await expect(executor.executeMany({ ...input, actions: [removal], paceRefusal: 'throw', deferredIntent: first }))
        .resolves.toMatchObject([{ status: 'rejected' }]);
      await expect(executor.executeMany({ ...input, actions: [removal], paceRefusal: 'throw', deferredIntent: second }))
        .resolves.toMatchObject([{ status: 'executed' }]);
    });
  });

  it('shares a history bundle with a member without adding them or requiring admin', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, {
      ...capabilities(),
      botIsAdmin: false,
      botIsSuperAdmin: false
    });
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.sendHistoryBundle']),
      managementMode: 'MANAGE',
      action: {
        type: 'group.sendHistoryBundle',
        groupWid: 'group@g.us',
        userWids: ['user@c.us'],
        selectedMessageCount: 100,
        reason: 'new-member'
      }
    });

    expect(transport.sentMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'sendGroupHistoryBundle',
        chatId: 'group@g.us',
        payload: { participantWids: ['user@c.us'], options: { selectedMessageCount: 100 } }
      })
    ]));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'group.sendHistoryBundle.sent',
      metadataJson: expect.objectContaining({ historyReceiverCount: 1 })
    }));
  });

  it('retains the document when the provider receipt resolves to a different identity', async () => {
    const transport = new MockTransportAdapter();
    const executor = executorFor({ transport, audit: auditMock(), authorizeArrivalArchive: async () => true });
    const send = transport.sendGroupHistoryBundle.bind(transport);
    vi.spyOn(transport, 'sendGroupHistoryBundle').mockImplementation(async (...args) => ({
      ...await send(...args), requestedParticipantWids: ['other@c.us'], sharedMessageCount: 1
    }));
    const outcomes = await executor.executeMany({ ...baseInput(['group.sendHistoryBundle']), actions: [
      { type: 'group.sendHistoryBundle', groupWid: 'one@g.us', userWids: ['351900000001@c.us'], selectedMessageCount: 100, reason: 'new-member' },
      { type: 'message.sendTextAndDocument', chatId: '10000000000029@lid', archiveSourceChatId: 'one@g.us', unlessHistoryBundleShared: 100,
        file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') },
        successAudit: { action: 'archive.sent', metadataJson: { sendableMessageCount: 1 } } }
    ] });
    expect(outcomes[1]?.reason).toBeUndefined();
    expect(transport.sentMessages.at(-1)?.kind).toBe('document');
  });

  it('defers a denied archive part with its source and no file bytes, then stops at the retry limit', async () => {
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const executor = executorFor({ transport, queue, audit: auditMock(), authorizeArrivalArchive: async () => false });
    const run = (attempt: number) => executor.executeMany({ ...baseInput([], ['archive.resume']), actions: [{
      type: 'message.sendTextAndDocument', chatId: '10000000000029@lid', archiveSourceChatId: 'group@g.us',
      idempotencyKey: 'file-2', retryJob: { jobName: 'archive.resume', attempt, payload: { part: 2 } },
      file: { filename: 'history.pdf', mimeType: 'application/pdf', buffer: Buffer.from('archive') }
    }] });
    expect((await run(0))[0]?.status).toBe('deferred');
    expect(queue.add.mock.calls[0]![1].payload).toMatchObject({
      groupWid: 'group@g.us', jobName: 'archive.resume', payload: { part: 2, attempt: 1 }
    });
    expect((await run(3))[0]?.status).toBe('failed');
    expect(queue.add).toHaveBeenCalledOnce();
    expect(transport.sentMessages).toEqual([]);
  });

  it('suppresses only the matching member’s archive files after WhatsApp confirms a native bundle in the same batch', async () => {
    const transport = new MockTransportAdapter();
    const executor = executorFor({ transport, audit: auditMock(), authorizeArrivalArchive: async () => true });
    const recipient = '351900000001@c.us';
    const deliveryChatId = '10000000000029@lid';
    const send = transport.sendGroupHistoryBundle.bind(transport);
    vi.spyOn(transport, 'sendGroupHistoryBundle').mockImplementation(async (...args) => ({
      ...await send(...args), requestedParticipantWids: ['351900000001@s.whatsapp.net']
    }));
    const bundle = { type: 'group.sendHistoryBundle', groupWid: 'one@g.us',
      selectedMessageCount: 100, reason: 'new-member' } as const;
    const file = { type: 'message.sendTextAndDocument', chatId: deliveryChatId, archiveSourceChatId: 'one@g.us',
      unlessHistoryBundleShared: 100, file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') } } as const;
    const request = baseInput(['group.sendHistoryBundle']);
    const outcomes = await executor.executeMany({ ...request, actions: [
      { ...bundle, userWids: [recipient] }, file, file, { ...file, chatId: 'other@c.us' },
      { ...file, archiveSourceChatId: 'two@g.us' }, { ...file, unlessHistoryBundleShared: 50 }
    ] });
    expect(outcomes.slice(1, 3).map(item => item.reason)).toEqual(Array(2).fill('history bundle shared with recipient'));
    expect(transport.sentMessages.map(item => item.kind)).toEqual(['sendGroupHistoryBundle', 'document', 'document', 'document']);
    await executor.executeMany({ ...request, actions: [file] });
    expect(transport.sentMessages.filter(item => item.kind === 'document')).toHaveLength(4);
  });

  it.each([[1, 2, true], [2, 2, false], [1, undefined, true]] as const)(
    'compares the %s actual bundle records with the archive count %s', async (shared, expected, keepDocument) => {
      const transport = new MockTransportAdapter();
      const recipient = '351900000001@c.us';
      vi.spyOn(transport, 'sendGroupHistoryBundle').mockResolvedValueOnce({
        chatId: 'one@g.us', requestedParticipantWids: [recipient], selectedMessageCount: 100,
        historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: shared
      });
      const executor = executorFor({ transport, audit: auditMock(), authorizeArrivalArchive: async () => true });
      await executor.executeMany({ ...baseInput(['group.sendHistoryBundle']), actions: [
        { type: 'group.sendHistoryBundle', groupWid: 'one@g.us', userWids: [recipient], selectedMessageCount: 100, reason: 'new-member' },
        { type: 'message.sendTextAndDocument', chatId: '10000000000029@lid', archiveSourceChatId: 'one@g.us',
          unlessHistoryBundleShared: 100, file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') },
          successAudit: { action: 'send-group-history.sent', metadataJson: { sendableMessageCount: expected } } }
      ] });
      expect(transport.sentMessages.some(row => row.kind === 'document')).toBe(keepDocument);
    }
  );

  it.each([
    // The archive counts 19, but 2 are photos no bundle may carry: the bundle carried everything it could.
    [17, 19, { leftOut: 0, capacity: 100 }, false],
    // An archived file the bundle could carry did not make it.
    [17, 19, { leftOut: 1, capacity: 100 }, true],
    // Without the share's own account of the archive, only the counts can match.
    [17, 19, undefined, true],
    // The archive is longer than this bundle can hold.
    [50, 60, { leftOut: 0, capacity: 50 }, true],
    [17, undefined, { leftOut: 0, capacity: 100 }, true]
  ] as const)('judges %s bundle records against %s archived by what the bundle could carry (%o)',
    async (shared, expected, archiveCoverage, keepDocument) => {
      const transport = new MockTransportAdapter();
      const recipient = '351900000001@c.us';
      vi.spyOn(transport, 'sendGroupHistoryBundle').mockResolvedValueOnce({
        chatId: 'one@g.us', requestedParticipantWids: [recipient], selectedMessageCount: 100,
        historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: shared,
        ...(archiveCoverage ? { archiveCoverage } : {})
      });
      const executor = executorFor({ transport, audit: auditMock(), authorizeArrivalArchive: async () => true });
      const outcomes = await executor.executeMany({ ...baseInput(['group.sendHistoryBundle']), actions: [
        { type: 'group.sendHistoryBundle', groupWid: 'one@g.us', userWids: [recipient], selectedMessageCount: 100, reason: 'new-member' },
        { type: 'message.sendTextAndDocument', chatId: '10000000000029@lid', archiveSourceChatId: 'one@g.us',
          unlessHistoryBundleShared: 100, file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') },
          successAudit: { action: 'send-group-history.sent', metadataJson: { sendableMessageCount: expected } } }
      ] });
      expect(transport.sentMessages.some(row => row.kind === 'document')).toBe(keepDocument);
      expect(outcomes[1]?.reason).toBe(keepDocument ? undefined : 'history bundle shared with recipient');
    }
  );

  it.each([
    // Archive Courier 0.17.0 counts what a share could carry: the files hold 30, polls included, and the share carried its 26.
    [26, 26, 30, undefined, false],
    // One message the share could carry did not make it.
    [25, 26, 26, undefined, true],
    [25, 26, 30, { leftOut: 1, capacity: 100 }, true],
    // The share left out nothing it could carry, although the counts differ (a live copy stood in for an archived one).
    [27, 26, 30, { leftOut: 0, capacity: 100 }, false]
  ] as const)('judges %s bundle records against the native history count %s (files: %s, coverage %o)',
    async (shared, nativeCount, fileCount, archiveCoverage, keepDocument) => {
      const transport = new MockTransportAdapter();
      const recipient = '351900000001@c.us';
      vi.spyOn(transport, 'sendGroupHistoryBundle').mockResolvedValueOnce({
        chatId: 'one@g.us', requestedParticipantWids: [recipient], selectedMessageCount: 100,
        historyReceiverCount: 1, nonHistoryReceiverCount: 0, sharedMessageCount: shared,
        ...(archiveCoverage ? { archiveCoverage } : {})
      });
      const audit = auditMock();
      const executor = executorFor({ transport, audit, authorizeArrivalArchive: async () => true });
      const outcomes = await executor.executeMany({ ...baseInput(['group.sendHistoryBundle']), actions: [
        { type: 'group.sendHistoryBundle', groupWid: 'one@g.us', userWids: [recipient], selectedMessageCount: 100, reason: 'new-member' },
        { type: 'message.sendTextAndDocument', chatId: '10000000000029@lid', archiveSourceChatId: 'one@g.us',
          unlessHistoryBundleShared: 100, file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') },
          successAudit: { action: 'send-group-history.sent',
            metadataJson: { sendableMessageCount: fileCount, nativeHistoryMessageCount: nativeCount } } }
      ] });
      expect(transport.sentMessages.some(row => row.kind === 'document')).toBe(keepDocument);
      expect(outcomes[1]?.reason).toBe(keepDocument ? undefined : 'history bundle shared with recipient');
      if (!keepDocument) {
        // The skip names both numbers, so a reader can see the share and the count agree.
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed',
          metadataJson: { reason: 'history bundle shared with recipient', sharedMessageCount: shared, archiveMessageCount: nativeCount } }));
      }
    }
  );

  it.each(['history-disabled', 'web-unavailable', 'no-history-receivers', 'rejected', 'lookup-error', 'send-error'] as const)(
    'delivers the authorized archive when native history returns %s', async (failure) => {
      const transport = new MockTransportAdapter();
      const executor = executorFor({ transport, audit: auditMock(), authorizeArrivalArchive: async () => true });
      if (failure === 'lookup-error') vi.spyOn(transport, 'getGroupCapabilities').mockRejectedValueOnce(new Error('offline'));
      else if (failure === 'send-error') vi.spyOn(transport, 'sendGroupHistoryBundle').mockRejectedValueOnce(new Error('offline'));
      else if (failure !== 'rejected') vi.spyOn(transport, 'sendGroupHistoryBundle').mockResolvedValueOnce({
        chatId: 'one@g.us', requestedParticipantWids: ['user@c.us'], selectedMessageCount: 100,
        historyReceiverCount: 0, nonHistoryReceiverCount: 1, skippedReason: failure
      });
      await executor.executeMany({ ...baseInput(failure === 'rejected' ? [] : ['group.sendHistoryBundle']),
        actions: [
          { type: 'group.sendHistoryBundle', groupWid: 'one@g.us', userWids: ['user@c.us'], selectedMessageCount: 100, reason: 'new-member' },
          { type: 'message.sendTextAndDocument', chatId: 'user@c.us', archiveSourceChatId: 'one@g.us', unlessHistoryBundleShared: 100,
            file: { filename: 'history.txt', mimeType: 'text/plain', buffer: Buffer.from('archive') } }
        ] });
      expect(transport.sentMessages.map(item => item.kind)).toEqual(['document']);
    }
  );

  it('sets the bot member tag without requiring admin capabilities', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, {
      ...capabilities(),
      botIsAdmin: false,
      botIsSuperAdmin: false
    });
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.setMemberTag']),
      managementMode: 'MANAGE',
      action: { type: 'group.setMemberTag', groupWid: 'group@g.us', tag: 'Sou um bot.', reason: 'test' }
    });

    expect(transport.sentMessages).toEqual(expect.arrayContaining([
      { chatId: 'group@g.us', kind: 'setGroupMemberTag', payload: { tag: 'Sou um bot.' } }
    ]));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('skips a group setting WhatsApp already has and records the ones it writes (12-01 start bursts)', async () => {
    const transport = new MockTransportAdapter();
    const setApproval = vi.spyOn(transport, 'setGroupMembershipApprovalMode');
    const lock = vi.spyOn(transport, 'setGroupMessagesAdminsOnly');
    const audit = auditMock();
    const record = vi.fn(async () => undefined);
    const known = { observedAt: new Date(), joinApprovalRequired: true, isAnnounce: false };
    const executor = executorFor({ transport, audit, knownGroupSettings: { read: vi.fn(async () => known), record } });

    const outcomes = await executor.executeMany({
      ...baseInput(['group.setMembershipApprovalMode', 'group.lockMessages']),
      managementMode: 'MANAGE',
      actions: [
        { type: 'group.setMembershipApprovalMode', groupWid: 'group@g.us', enabled: true, reason: 'gate' },
        { type: 'group.lockMessages', groupWid: 'group@g.us', reason: 'announce' }
      ]
    });

    expect(setApproval).not.toHaveBeenCalled();
    expect(lock).toHaveBeenCalledWith('group@g.us', true);
    expect(outcomes).toEqual([
      { type: 'group.setMembershipApprovalMode', status: 'executed', reason: 'already in effect' },
      { type: 'group.lockMessages', status: 'executed' }
    ]);
    expect(record).toHaveBeenCalledWith('group@g.us', { isAnnounce: true });
  });

  it('writes a group setting when the synced metadata is old or missing', async () => {
    const transport = new MockTransportAdapter();
    const setApproval = vi.spyOn(transport, 'setGroupMembershipApprovalMode');
    const stale = { observedAt: new Date(Date.now() - 2 * 86_400_000), joinApprovalRequired: true };
    const executor = executorFor({ transport, audit: auditMock(), knownGroupSettings: { read: vi.fn(async () => stale), record: vi.fn(async () => undefined) } });
    await executor.executeMany({ ...baseInput(['group.setMembershipApprovalMode']), managementMode: 'MANAGE',
      actions: [{ type: 'group.setMembershipApprovalMode', groupWid: 'group@g.us', enabled: true, reason: 'gate' }] });
    expect(setApproval).toHaveBeenCalledWith('group@g.us', true);
  });

  it('executes expanded group and community admin action mappings', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const groups = groupsMock();
    const executor = executorFor({ transport, audit, groups });
    const dangerousActions = [
      'group.addParticipantsWithHistory',
      'group.setAddMembersAdminsOnly',
      'group.setInviteLinkAdminsOnly',
      'group.setMembershipApprovalMode',
      'group.setDisappearingMessages',
      'group.setReportToAdminMode',
      'group.setHistoryShareMode',
      'group.setPicture',
      'group.deletePicture',
      'group.create',
      'community.create',
      'community.createChildGroup',
      'community.setGroupCreateEveryoneAllowed',
      'community.setMemberAddEveryoneAllowed',
      'chat.delete'
    ];

    await executor.executeMany({
      ...baseInput(dangerousActions),
      managementMode: 'MANAGE',
      actions: [
        {
          type: 'group.addParticipantsWithHistory',
          groupWid: 'group@g.us',
          userWids: ['user@c.us'],
          selectedMessageCount: 50,
          autoSendInviteV4: true,
          comment: 'welcome',
          reason: 'history'
        },
        { type: 'group.setAddMembersAdminsOnly', groupWid: 'group@g.us', enabled: true, reason: 'members' },
        { type: 'group.setInviteLinkAdminsOnly', groupWid: 'group@g.us', enabled: true, reason: 'link' },
        { type: 'group.setMembershipApprovalMode', groupWid: 'group@g.us', enabled: true, reason: 'approval' },
        { type: 'group.setDisappearingMessages', groupWid: 'group@g.us', durationSeconds: 604800, reason: 'retention' },
        { type: 'group.setReportToAdminMode', groupWid: 'group@g.us', enabled: false, reason: 'review' },
        { type: 'group.setHistoryShareMode', groupWid: 'group@g.us', mode: 'admin_share', reason: 'share' },
        {
          type: 'group.setPicture',
          groupWid: 'group@g.us',
          file: { filename: 'group.png', mimeType: 'image/png', buffer: Buffer.from('png') },
          reason: 'picture'
        },
        { type: 'group.deletePicture', groupWid: 'group@g.us', reason: 'picture' },
        { type: 'group.create', title: 'Launch Crew', participantWids: ['user@c.us'], reason: 'create' },
        { type: 'community.create', title: 'Launch Community', description: 'Coordination', reason: 'create' },
        {
          type: 'community.createChildGroup',
          parentCommunityWid: 'community@g.us',
          title: 'Child Crew',
          participantWids: ['child@c.us'],
          reason: 'child'
        },
        { type: 'community.setGroupCreateEveryoneAllowed', communityWid: 'community@g.us', enabled: true, reason: 'setting' },
        { type: 'community.setMemberAddEveryoneAllowed', communityWid: 'community@g.us', enabled: false, reason: 'setting' },
        { type: 'chat.delete', chatId: 'group@g.us', reason: 'cleanup' }
      ]
    });

    expect(transport.sentMessages).toEqual(expect.arrayContaining([
      {
        chatId: 'group@g.us',
        kind: 'addParticipantsWithHistory',
        payload: {
          participantWids: ['user@c.us'],
          options: { selectedMessageCount: 50, autoSendInviteV4: true, comment: 'welcome' }
        }
      },
      { chatId: 'group@g.us', kind: 'setGroupAddMembersAdminsOnly', payload: { enabled: true } },
      { chatId: 'group@g.us', kind: 'setGroupInviteLinkAdminsOnly', payload: { enabled: true } },
      { chatId: 'group@g.us', kind: 'setGroupMembershipApprovalMode', payload: { enabled: true } },
      { chatId: 'group@g.us', kind: 'setGroupDisappearingMessages', payload: { durationSeconds: 604800 } },
      { chatId: 'group@g.us', kind: 'setGroupReportToAdminMode', payload: { enabled: false } },
      { chatId: 'group@g.us', kind: 'setGroupHistoryShareMode', payload: { mode: 'admin_share' } },
      { chatId: 'group@g.us', kind: 'setGroupPicture', payload: { filename: 'group.png', mimeType: 'image/png' } },
      { chatId: 'group@g.us', kind: 'deleteGroupPicture', payload: {} },
      { chatId: 'community@g.us', kind: 'setCommunityGroupCreateEveryoneAllowed', payload: { enabled: true } },
      { chatId: 'community@g.us', kind: 'setCommunityMemberAddEveryoneAllowed', payload: { enabled: false } },
      { chatId: 'group@g.us', kind: 'deleteChat', payload: {} }
    ]));
    expect(transport.sentMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'createGroup', payload: expect.objectContaining({ title: 'Launch Crew' }) }),
      expect.objectContaining({ kind: 'createCommunity', payload: expect.objectContaining({ title: 'Launch Community' }) }),
      expect.objectContaining({
        kind: 'createCommunitySubgroupCandidate',
        payload: expect.objectContaining({
          title: 'Child Crew'
        })
      })
    ]));
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith({
      childChatId: 'mock-created-community-subgroup-3@g.us',
      parentCommunityChatId: 'community@g.us',
      displayName: 'Child Crew',
      unitId: 'scope-1',
      metadataSource: 'plugin.action.community.createChildGroup',
      transport
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('checkpoints an atomic community child before readback verification and leaves it incomplete on failure', async () => {
    const transport = new MockTransportAdapter();
    const link = vi.spyOn(transport, 'linkCommunityGroup').mockRejectedValue(
      new Error('semantic community link rejection')
    );
    const audit = auditMock();
    const groups = groupsMock();
    const executor = executorFor({ transport, audit, groups });

    await executor.execute({
      ...baseInput(['community.createChildGroup']),
      managementMode: 'MANAGE',
      action: {
        type: 'community.createChildGroup',
        parentCommunityWid: 'community@g.us',
        title: 'Candidate Crew',
        participantWids: ['member@c.us'],
        reason: 'checkpoint-before-link'
      }
    });

    expect(groups.registerCandidate).toHaveBeenCalledWith(
      'scope-1',
      'mock-created-community-subgroup-1@g.us',
      'Candidate Crew'
    );
    expect(link).toHaveBeenCalledWith(
      'mock-created-community-subgroup-1@g.us',
      'community@g.us',
      [expect.objectContaining({ identityId: 'identity-actor' })],
      [],
      { mutationPolicy: 'verify_only' }
    );
    expect(groups.registerCandidate.mock.invocationCallOrder[0]).toBeLessThan(link.mock.invocationCallOrder[0]!);
    expect(groups.registerLinkedCommunityChild).not.toHaveBeenCalled();
    expect(transport.sentMessages).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'addParticipant' })
    ]));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'semantic community link rejection' }
    }));
  });

  it('reconciles child attendees best-effort and promotes the candidate only after a successful link', async () => {
    const transport = new MockTransportAdapter();
    const link = vi.spyOn(transport, 'linkCommunityGroup');
    const addParticipant = vi.spyOn(transport, 'addParticipant')
      .mockRejectedValueOnce(new Error('invite unavailable'))
      .mockResolvedValueOnce({
        participantWid: 'added@c.us',
        status: 'added',
        statusCode: 200,
        message: 'The participant was added successfully',
        isInviteV4Sent: false
      });
    const resolveStableIdentity = vi.fn(async (reference: string) => {
      if (reference === 'unresolved@lid') {
        throw new Error('identity unavailable');
      }
      if (reference === 'actor@c.us') {
        return identityAddressResolution(
          reference,
          [reference],
          reference,
          undefined,
          'identity:actor'
        );
      }
      const deliveryChatId = reference === 'failed@lid' ? 'failed@c.us' : 'added@c.us';
      return identityAddressResolution(
        reference,
        [reference, deliveryChatId],
        deliveryChatId,
        undefined,
        `identity:${deliveryChatId}`
      );
    });
    const audit = auditMock();
    const groups = groupsMock();
    const executor = executorFor({
      transport,
      audit,
      groups,
      identityAddresses: { resolveStableIdentity }
    });

    await executor.execute({
      ...baseInput(['community.createChildGroup']),
      managementMode: 'MANAGE',
      action: {
        type: 'community.createChildGroup',
        parentCommunityWid: 'community@g.us',
        title: 'Candidate Crew',
        participantWids: ['unresolved@lid', 'failed@lid', 'added@lid'],
        reason: 'best-effort-attendees'
      }
    });

    expect(groups.registerCandidate.mock.invocationCallOrder[0]).toBeLessThan(link.mock.invocationCallOrder[0]!);
    const firstAttendeeResolutionIndex = resolveStableIdentity.mock.calls.findIndex(
      ([reference]) => ['unresolved@lid', 'failed@lid', 'added@lid'].includes(reference)
    );
    expect(firstAttendeeResolutionIndex).toBeGreaterThanOrEqual(0);
    expect(link.mock.invocationCallOrder[0]).toBeLessThan(
      resolveStableIdentity.mock.invocationCallOrder[firstAttendeeResolutionIndex]!
    );
    expect(link.mock.invocationCallOrder[0]).toBeLessThan(addParticipant.mock.invocationCallOrder[0]!);
    expect(addParticipant).toHaveBeenNthCalledWith(
      1,
      'mock-created-community-subgroup-1@g.us',
      'failed@c.us'
    );
    expect(addParticipant).toHaveBeenNthCalledWith(
      2,
      'mock-created-community-subgroup-1@g.us',
      'added@c.us'
    );
    expect(addParticipant.mock.invocationCallOrder.at(-1)).toBeLessThan(
      groups.registerLinkedCommunityChild.mock.invocationCallOrder[0]!
    );
    expect(groups.registerLinkedCommunityChild).toHaveBeenCalledWith(expect.objectContaining({
      childChatId: 'mock-created-community-subgroup-1@g.us',
      parentCommunityChatId: 'community@g.us',
      displayName: 'Candidate Crew'
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.community.createChildGroup.attendee_reconciliation',
      metadataJson: {
        attendeeOutcomes: {
          'unresolved@lid': {
            status: 'failed',
            reason: 'Authoritative identity resolution failed: identity unavailable'
          },
          'failed@lid': { status: 'failed', reason: 'invite unavailable' },
          'added@lid': expect.objectContaining({ statusCode: 200 })
        }
      }
    }));
  });

  it('executes community unlink actions against the parent community capability', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['community.unlinkGroup']),
      managementMode: 'MANAGE',
      action: {
        type: 'community.unlinkGroup',
        groupWid: 'child@g.us',
        parentCommunityWid: 'community@g.us',
        reason: 'cleanup'
      }
    });

    expect(transport.sentMessages).toContainEqual({
      chatId: 'community@g.us',
      kind: 'unlinkCommunityGroup',
      payload: { childGroupJid: 'child@g.us' }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('executes community dismantle actions through the shared lifecycle helper', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'child@g.us', displayName: 'Child' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'child@g.us': { chatId: 'child@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
      },
      {
        ...capabilities(),
        botIsSuperAdmin: true
      }
    );
    const audit = auditMock();
    const afterGroupDismantle = vi.fn(async () => undefined);
    vi.spyOn(transport, 'getGroupParticipants').mockResolvedValue([
      { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false }
    ]);
    const executor = executorFor({ transport, audit, afterGroupDismantle });

    await executor.execute({
      ...baseInput(['community.dismantle']),
      managementMode: 'MANAGE',
      action: {
        type: 'community.dismantle',
        groupWid: 'community@g.us',
        reason: 'cleanup'
      }
    });

    expect(transport.sentMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ chatId: 'child@g.us', kind: 'leaveGroup' }),
      expect.objectContaining({ chatId: 'child@g.us', kind: 'deleteChat' }),
      expect.objectContaining({ chatId: 'community@g.us', kind: 'deactivateCommunity' }),
      expect.objectContaining({ chatId: 'community@g.us', kind: 'leaveGroup' }),
      expect.objectContaining({ chatId: 'community@g.us', kind: 'deleteChat' })
    ]));
    expect(afterGroupDismantle).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'community@g.us',
        childResults: [expect.objectContaining({ chatId: 'child@g.us', chatDeleted: true })]
      }),
      {
        kind: 'plugin_action',
        pluginId: 'test.plugin',
        actionType: 'community.dismantle',
        reason: 'cleanup'
      }
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('rejects dangerous actions not declared by the manifest', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.rejected' }));
  });

  it('rejects actions when required capability is missing', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {}, {
      ...capabilities(),
      canRemoveMembers: false
    });
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      action: { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' }
    });

    expect(transport.sentMessages).toHaveLength(0);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.rejected',
      metadataJson: { reason: 'Bot capability missing: canRemoveMembers' }
    }));
  });

  it('records lifecycle preflight failure when dismantle is requested without group admin authority', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Group' }
    ], [], {}, {}, {
      ...capabilities(),
      botIsAdmin: false,
      canRemoveMembers: false
    });
    const audit = auditMock();
    const afterGroupDismantle = vi.fn(async () => undefined);
    const executor = executorFor({ transport, audit, afterGroupDismantle });

    await executor.execute({
      ...baseInput(['group.dismantle']),
      managementMode: 'MANAGE',
      action: { type: 'group.dismantle', groupWid: 'group@g.us', reason: 'cleanup' }
    });

    expect(transport.sentMessages).toEqual([]);
    expect(afterGroupDismantle).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'Bot is not a group admin for group@g.us.' }
    }));
  });

  it('uses the injected dismantle runner for plugin dismantle actions', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Group' }
    ]);
    const audit = auditMock();
    const dismantleManagedGroup = vi.fn(async () => ({
      chatId: 'group@g.us',
      alreadyAbsent: false,
      steps: [],
      removedParticipantWids: [],
      failedParticipantRemovals: [],
      communityUnlinked: false,
      left: true,
      chatDeleted: true
    }));
    const executor = executorFor({ transport, audit, dismantleManagedGroup });

    await executor.execute({
      ...baseInput(['group.dismantle']),
      unitId: 'scope-1',
      managementMode: 'MANAGE',
      action: { type: 'group.dismantle', groupWid: 'group@g.us', reason: 'cleanup' }
    });

    expect(transport.sentMessages).toEqual([]);
    expect(dismantleManagedGroup).toHaveBeenCalledWith({
      unitId: 'scope-1',
      chatId: 'group@g.us',
      source: {
        kind: 'plugin_action',
        pluginId: 'test.plugin',
        actionType: 'group.dismantle',
        reason: 'cleanup'
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('uses the injected community dismantle runner for plugin community dismantle actions', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'community@g.us', displayName: 'Community' }
    ]);
    const audit = auditMock();
    const dismantleCommunity = vi.fn(async () => ({
      chatId: 'community@g.us',
      alreadyAbsent: false,
      steps: [],
      removedParticipantWids: [],
      failedParticipantRemovals: [],
      communityUnlinked: false,
      communityDeactivated: true,
      left: true,
      chatDeleted: true
    }));
    const executor = executorFor({ transport, audit, dismantleCommunity });

    await executor.execute({
      ...baseInput(['community.dismantle']),
      unitId: 'scope-1',
      managementMode: 'MANAGE',
      action: { type: 'community.dismantle', groupWid: 'community@g.us', reason: 'cleanup' }
    });

    expect(transport.sentMessages).toEqual([]);
    expect(dismantleCommunity).toHaveBeenCalledWith({
      unitId: 'scope-1',
      chatId: 'community@g.us',
      source: {
        kind: 'plugin_action',
        pluginId: 'test.plugin',
        actionType: 'community.dismantle',
        reason: 'cleanup'
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('audits failed transport operations and continues later actions', async () => {
    class FailingTransport extends MockTransportAdapter {
      override async removeParticipant(): Promise<void> {
        throw new Error('transport failed');
      }
    }
    const transport = new FailingTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.executeMany({
      ...baseInput(['group.removeParticipant']),
      managementMode: 'MANAGE',
      actions: [
        { type: 'group.removeParticipant', groupWid: 'group@g.us', userWid: 'user@c.us', reason: 'spam' },
        { type: 'message.sendText', chatId: 'group@g.us', text: 'done' }
      ]
    });

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'transport failed' }
    }));
    expect(transport.sentMessages).toMatchObject([{ kind: 'text' }]);
  });

  it('stops a dependent action batch when a required media delivery fails', async () => {
    class FailingMediaTransport extends MockTransportAdapter {
      override async sendMedia(): Promise<never> {
        throw new Error('media delivery failed');
      }
    }
    const transport = new FailingMediaTransport();
    const audit = auditMock();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const executor = executorFor({ transport, audit, queue });

    await expect(executor.executeMany({
      ...baseInput([], ['complete']),
      managementMode: 'MANAGE',
      actions: [
        {
          type: 'message.sendMedia',
          chatId: 'group@g.us',
          file: { filename: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('photo') },
          abortBatchOnFailure: true
        },
        {
          type: 'plugin.enqueueJob',
          pluginId: 'test.plugin',
          jobName: 'complete',
          runAt: new Date(),
          payload: {},
          abortBatchOnFailure: true
        }
      ]
    })).rejects.toThrow('media delivery failed');

    expect(queue.add).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'media delivery failed' }
    }));
  });

  it('stops a dependent action batch when a required text delivery fails', async () => {
    class FailingTextTransport extends MockTransportAdapter {
      override async sendText(): Promise<never> {
        throw new Error('text delivery failed');
      }
    }
    const transport = new FailingTextTransport();
    const audit = auditMock();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue('outbox-1') };
    const executor = executorFor({ transport, audit, queue, outbox });

    await expect(executor.executeMany({
      ...baseInput([], ['complete']),
      managementMode: 'MANAGE',
      actions: [
        {
          type: 'message.sendText',
          chatId: 'group@g.us',
          text: 'complete',
          requiredRemoteChatId: 'group@g.us',
          abortBatchOnFailure: true
        },
        {
          type: 'plugin.enqueueJob',
          pluginId: 'test.plugin',
          jobName: 'complete',
          runAt: new Date(),
          payload: {},
          abortBatchOnFailure: true
        }
      ]
    })).rejects.toThrow('text delivery failed');

    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'text delivery failed' }
    }));
  });

  it('executes verified text and document sends as one audited action', async () => {
    const transport = new MockTransportAdapter();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendTextAndDocument',
        chatId: '351999000104@c.us',
        text: 'Catch up here.',
        file: {
          filename: 'history.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF')
        },
        successAudit: {
          action: 'send-group-history.sent',
          metadataJson: { messageCount: 12 }
        },
        failureAudit: {
          action: 'send-group-history.failed'
        }
      }
    });

    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'document',
        chatId: '351999000104@c.us',
        payload: {
          filename: 'history.pdf',
          mimeType: 'application/pdf',
          options: {
            caption: 'Catch up here.',
            waitForServerAck: true
          }
        }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.sent',
      metadataJson: expect.objectContaining({
        messageCount: 12,
        documentAck: 1
      })
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
  });

  it('stops a text-and-document batch when an atomic multipart send fails', async () => {
    const transport = new MockTransportAdapter();
    const sendDocument = vi.spyOn(transport, 'sendDocument')
      .mockRejectedValueOnce(new Error('first archive part failed'));
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    const file = {
      filename: 'history-part-001-of-002.html',
      mimeType: 'text/html; charset=utf-8',
      buffer: Buffer.from('<html>part</html>')
    };

    await expect(executor.executeMany({
      ...baseInput([]),
      managementMode: 'ASSIST',
      actions: [
        {
          type: 'message.sendTextAndDocument',
          chatId: '351999000104@c.us',
          text: 'Catch up here.',
          file,
          idempotencyKey: 'history:event-1:html:part:1',
          abortBatchOnFailure: true,
          failureAudit: { action: 'send-group-history.failed' }
        },
        {
          type: 'message.sendTextAndDocument',
          chatId: '351999000104@c.us',
          file: { ...file, filename: 'history-part-002-of-002.html' },
          idempotencyKey: 'history:event-1:html:part:2',
          abortBatchOnFailure: true
        }
      ]
    })).rejects.toThrow('first archive part failed');

    expect(sendDocument).toHaveBeenCalledTimes(1);
    expect(sendDocument).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ filename: 'history-part-001-of-002.html' }),
      expect.objectContaining({ idempotencyKey: 'history:event-1:html:part:1' })
    );
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.failed',
      metadataJson: { reason: 'first archive part failed' }
    }));
  });

  it('sends once to the authoritative address and records transport delivery metadata', async () => {
    class DeliveryMetadataTransport extends MockTransportAdapter {
      override async sendDocument(...args: Parameters<MockTransportAdapter['sendDocument']>): ReturnType<MockTransportAdapter['sendDocument']> {
        await super.sendDocument(...args);
        return Promise.resolve({
          messageId: 'true_10000000000027@lid_document',
          remoteChatId: '10000000000027@lid',
          ack: 1,
          addressMode: 'lid',
          deliveryChatId: '10000000000027@lid',
          attempts: [
            {
              addressMode: 'lid',
              chatId: '10000000000027@lid',
              messageId: 'true_10000000000027@lid_document',
              remoteChatId: '10000000000027@lid',
              ack: 1
            }
          ]
        });
      }
    }
    const transport = new DeliveryMetadataTransport();
    const audit = auditMock();
    const identityAddresses = {
      resolveStableIdentity: vi.fn(async () => ({
        originalWid: '351999000104@c.us',
        deliveryChatId: '10000000000027@lid',
        canonicalWid: '351999000104@c.us',
        mentionWid: '351999000104@c.us',
        addressBookWid: '351999000104@c.us',
        phoneWids: ['351999000104@c.us'],
        lidWids: ['10000000000027@lid'],
        aliases: ['351999000104@c.us', '10000000000027@lid'],
        dedupeKey: 'identity:ivo-id',
        identityId: 'ivo-id'
      }))
    };
    const executor = executorFor({ transport, audit, identityAddresses });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendTextAndDocument',
        chatId: '351999000104@c.us',
        text: 'Catch up here.',
        file: {
          filename: 'history.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF')
        },
        successAudit: {
          action: 'send-group-history.sent',
          metadataJson: { messageCount: 12 }
        },
        failureAudit: {
          action: 'send-group-history.failed'
        }
      }
    });

    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'document',
        chatId: '10000000000027@lid',
        payload: {
          options: {
            caption: 'Catch up here.',
            waitForServerAck: true
          }
        }
      }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.sent',
      metadataJson: expect.objectContaining({
        deliveryChatId: '10000000000027@lid',
        documentAddressMode: 'lid',
        documentDeliveryChatId: '10000000000027@lid',
        documentAttempts: [
          expect.objectContaining({
            addressMode: 'lid',
            chatId: '10000000000027@lid',
            ack: 1
          })
        ],
        documentAck: 1
      })
    }));
  });

  it('never turns arbitrary private delivery failures into public group sends', async () => {
    class PrivateRefusingTransport extends MockTransportAdapter {
      override async sendDocument(...args: Parameters<MockTransportAdapter['sendDocument']>): ReturnType<MockTransportAdapter['sendDocument']> {
        const [chatId] = args;
        if (!chatId.endsWith('@g.us')) {
          throw new Error(`private refused ${chatId}`);
        }
        return super.sendDocument(...args);
      }
    }
    const transport = new PrivateRefusingTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });
    const file = {
      filename: 'history.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF')
    };

    await executor.executeMany({
      ...baseInput([]),
      managementMode: 'ASSIST',
      actions: [
        {
          type: 'message.sendTextAndDocument',
          chatId: '351999000104@c.us',
          text: 'Catch up here.',
          file,
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['351999000104@c.us']
          },
          successAudit: {
            action: 'send-group-history.sent',
            metadataJson: { recipient: 'ivo' }
          },
          failureAudit: {
            action: 'send-group-history.failed'
          }
        },
        {
          type: 'message.sendTextAndDocument',
          chatId: '351999000107@c.us',
          text: 'Catch up here.',
          file: {
            ...file,
            buffer: Buffer.from('%PDF-regenerated')
          },
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['351999000107@c.us']
          },
          successAudit: {
            action: 'send-group-history.sent',
            metadataJson: { recipient: 'cosmin' }
          },
          failureAudit: {
            action: 'send-group-history.failed'
          }
        }
      ]
    });

    expect(transport.sentMessages).toEqual([]);
    const successRecords = audit.record.mock.calls
      .map(([record]) => record)
      .filter((record) => record.action === 'send-group-history.sent');
    expect(successRecords).toHaveLength(0);
    expect(audit.record.mock.calls
      .map(([record]) => record)
      .filter((record) => record.action === 'send-group-history.failed')).toHaveLength(2);
    expect(transport.sentMessages.some((message) => message.chatId.endsWith('@g.us'))).toBe(false);
  });

  it('records composite send failure audit and blocks success audit when delivery fails', async () => {
    class FailingDocumentTransport extends MockTransportAdapter {
      override async sendDocument(): Promise<never> {
        throw new Error('remote mismatch');
      }
    }
    const transport = new FailingDocumentTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await executor.execute({
      ...baseInput([]),
      managementMode: 'ASSIST',
      action: {
        type: 'message.sendTextAndDocument',
        chatId: '351999000104@c.us',
        text: 'Catch up here.',
        file: {
          filename: 'history.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF')
        },
        successAudit: {
          action: 'send-group-history.sent'
        },
        failureAudit: {
          action: 'send-group-history.failed',
          metadataJson: { filename: 'history.pdf' }
        }
      }
    });

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.failed',
      metadataJson: { filename: 'history.pdf', reason: 'remote mismatch' }
    }));
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.sent'
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'remote mismatch' }
    }));
  });

  it('stops action batches cooperatively when the cancellation signal aborts', async () => {
    const controller = new AbortController();
    class AbortAfterFirstSendTransport extends MockTransportAdapter {
      override async sendText(...args: Parameters<MockTransportAdapter['sendText']>): ReturnType<MockTransportAdapter['sendText']> {
        const result = await super.sendText(...args);
        controller.abort(new AssistantCancelledError());
        return result;
      }
    }
    const transport = new AbortAfterFirstSendTransport();
    const audit = auditMock();
    const executor = executorFor({ transport, audit });

    await expect(executor.executeMany({
      ...baseInput([]),
      managementMode: 'ASSIST',
      signal: controller.signal,
      actions: [
        { type: 'message.sendText', chatId: 'group@g.us', text: 'first' },
        { type: 'message.sendText', chatId: 'group@g.us', text: 'second' }
      ]
    })).rejects.toBeInstanceOf(AssistantCancelledError);

    expect(transport.sentMessages).toMatchObject([
      { kind: 'text', payload: { text: 'first' } }
    ]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.executed' }));
    expect(audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'plugin.action.failed' }));
  });

  it.each([false, true])('waits for a pinned private introduction before packs and follow-up jobs (failure=%s)', async (fail) => {
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const outbox = { enqueue: vi.fn().mockResolvedValue(undefined) };
    const executor = executorFor({ transport, audit: auditMock(), queue, outbox });
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(transport, 'sendText').mockImplementation(async () => {
      entered();
      await blocked;
      if (fail) throw new Error('announcement failed');
      return { messageId: 'introduction' };
    });
    const sendPack = vi.spyOn(transport, 'sendStickerPack');
    const delivery = executor.executeMany({
      ...baseInput([], ['deliver']),
      actions: [
        { type: 'message.sendText', chatId: 'subscriber@c.us', requiredRemoteChatId: 'subscriber@c.us',
          abortBatchOnFailure: true, text: 'Sending 114 stickers in 2 packs.' },
        { type: 'message.sendStickerPack', chatId: 'subscriber@c.us', abortBatchOnFailure: true,
          pack: { id: 'delivery-1', name: 'Stickers (1/2)', stickers: [{ file: { filename: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('webp') } }] } },
        { type: 'plugin.enqueueJob', pluginId: 'test.plugin', jobName: 'deliver', runAt: new Date(), payload: {} }
      ]
    });
    await ready;
    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(sendPack).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    release();
    if (fail) {
      await expect(delivery).rejects.toThrow('announcement failed');
      expect(sendPack).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    } else {
      await delivery;
      expect(sendPack).toHaveBeenCalledOnce();
      expect(queue.add).toHaveBeenCalledOnce();
      expect(sendPack.mock.invocationCallOrder[0]).toBeLessThan(queue.add.mock.invocationCallOrder[0]!);
    }
  });

  it('validates declared plugin job names', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const audit = auditMock();
    const executor = executorFor({ audit, queue });

    await executor.execute({
      ...baseInput([], ['digest']),
      managementMode: 'OBSERVE',
      action: {
        type: 'plugin.enqueueJob',
        pluginId: 'test.plugin',
        jobName: 'unknown',
        runAt: new Date(),
        payload: {}
      }
    });
    await executor.execute({
      ...baseInput([], ['digest']),
      managementMode: 'OBSERVE',
      action: {
        type: 'plugin.enqueueJob',
        pluginId: 'test.plugin',
        jobName: 'digest',
        runAt: new Date(),
        payload: {}
      }
    });

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('plugin.job', expect.any(Object), expect.any(Object));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'plugin.action.failed',
      metadataJson: { reason: 'Plugin job is not declared in manifest: unknown' }
    }));
  });
});

function executorFor(input: {
  covered?: boolean;
  transport?: MockTransportAdapter | undefined;
  audit: ReturnType<typeof auditMock>;
  queue?: { add: ReturnType<typeof vi.fn> } | undefined;
  outbox?: { enqueue: ReturnType<typeof vi.fn> } | undefined;
  identityAddresses?: Partial<ConstructorParameters<typeof PluginActionExecutor>[0]['identityAddresses']> | undefined;
  afterGroupDismantle?: ReturnType<typeof vi.fn> | undefined;
  afterMessageSend?: ConstructorParameters<typeof PluginActionExecutor>[0]['afterMessageSend'] | undefined;
  dismantleManagedGroup?: ConstructorParameters<typeof PluginActionExecutor>[0]['dismantleManagedGroup'] | undefined;
  dismantleCommunity?: ConstructorParameters<typeof PluginActionExecutor>[0]['dismantleCommunity'] | undefined;
  groups?: ReturnType<typeof groupsMock> | undefined;
  knownGroupSettings?: ConstructorParameters<typeof PluginActionExecutor>[0]['knownGroupSettings'] | undefined;
  authorizeArrivalArchive?: ConstructorParameters<typeof PluginActionExecutor>[0]['authorizeArrivalArchive'];
  actionIntents?: MemoryActionIntents | undefined;
}): PluginActionExecutor {
  const identityAddresses = Object.assign(new IdentityAddressTestDouble([{
    wid: '351900000001@c.us',
    aliases: ['351900000001@c.us', '351900000001@s.whatsapp.net', '10000000000029@lid'],
    deliveryChatId: '10000000000029@lid',
    identityId: 'identity-actor'
  }]), input.identityAddresses ?? {});
  return new PluginActionExecutor({
    coversGroup: async () => input.covered !== false,
    transport: input.transport ?? new MockTransportAdapter(),
    audit: input.audit,
    queue: (input.queue ?? { add: vi.fn().mockResolvedValue(undefined) }) as never,
    ...(input.outbox ? { outbox: input.outbox as never } : {}),
    identityAddresses,
    groups: input.groups ?? groupsMock(),
    ...(input.dismantleManagedGroup ? { dismantleManagedGroup: input.dismantleManagedGroup } : {}),
    ...(input.dismantleCommunity ? { dismantleCommunity: input.dismantleCommunity } : {}),
    ...(input.afterGroupDismantle ? { afterGroupDismantle: input.afterGroupDismantle } : {}),
    ...(input.afterMessageSend ? { postSendPluginId: 'official.nl-assistant', afterMessageSend: input.afterMessageSend } : {}),
    ...(input.knownGroupSettings ? { knownGroupSettings: input.knownGroupSettings } : {}),
    ...(input.actionIntents ? { actionIntents: { store: input.actionIntents, accountId: 'account-1' } } : {}),
    authorizeArrivalArchive: input.authorizeArrivalArchive
  });
}

function groupsMock() {
  return {
    registerCandidate: vi.fn(async () => undefined),
    setGroupSubject: vi.fn(async () => undefined),
    registerLinkedCommunityChild: vi.fn(async () => ({
      id: 'child-group',
      chatId: 'child@g.us',
      displayName: 'Child Crew',
      enrollmentStatus: EnrollmentStatus.ENROLLED,
      managementMode: ManagementMode.MANAGE,
      scopes: [],
      createdAt: new Date('2026-07-10T00:00:00.000Z'),
      updatedAt: new Date('2026-07-10T00:00:00.000Z')
    }))
  };
}

function baseInput(dangerousActions: string[], backgroundJobs: string[] = []) {
  return {
    pluginId: 'test.plugin',
    manifest: manifest(dangerousActions, backgroundJobs),
    unitId: 'scope-1',
    actorIdentityId: 'identity-actor',
    groupId: 'group-1',
    groupWid: 'group@g.us'
  };
}

function manifest(dangerousActions: string[], backgroundJobs: string[]): PluginManifest {
  return {
    pluginId: 'test.plugin',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'test.plugin',
    descriptionKey: 'test.plugin.description',
    defaultMessages: { 'test.plugin.description': 'Test plugin.' },
    commands: [],
    eventSubscriptions: ['message'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions,
    backgroundJobs,
    cancellation: { workflows: [] }
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function auditMock() {
  return {
    record: vi.fn().mockResolvedValue(undefined)
  };
}
