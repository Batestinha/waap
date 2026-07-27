import { describe, expect, it, vi } from 'vitest';
import type { ChatArchiveExportFormat } from '../../../../src/platform/chatArchive/chatArchiveExportService';
import type { PluginAction } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginParticipantChangeEvent } from '../../../../src/platform/pluginRuntime/types';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { createSendGroupHistoryHooks } from '../../../../src/plugins/official/send-group-history/hooks';
import { sendGroupHistoryManifest } from '../../../../src/plugins/official/send-group-history/manifest';
import { parseSendGroupHistoryConfig } from '../../../../src/plugins/official/send-group-history/config';
import {
  isSendGroupHistorySystemMessageType,
  sendableGroupHistoryMessageCount
} from '../../../../src/plugins/official/send-group-history/systemMessages';
import { runtimeContext } from './testUtils';

describe('official.send-group-history', () => {
  it('defaults policy preparation on without enabling delivery', () => {
    expect(parseSendGroupHistoryConfig({})).toMatchObject({
      enabled: false,
      ensureArchivePolicy: true,
      sendOnJoin: true,
      sendOnAdd: true,
      sendOnApproval: true,
      formats: ['pdf'],
      exemptGroupChatIds: [],
      historyDays: null
    });
  });

  it('validates and deduplicates configured archive formats', () => {
    expect(parseSendGroupHistoryConfig({ formats: ['html', 'pdf', 'html', 'json'] }).formats)
      .toEqual(['html', 'pdf', 'json']);
    expect(() => parseSendGroupHistoryConfig({ formats: [] })).toThrow(/select at least one archive export format/);
    expect(() => parseSendGroupHistoryConfig({ formats: ['docx'] })).toThrow();
  });

  it('rejects unknown intro text template variables', () => {
    expect(() => parseSendGroupHistoryConfig({ introText: 'History for {roomTitle}.' })).toThrow(/unknown template variable/);
  });

  it.each([
    'e2e_notification',
    'group_notification',
    'broadcast_notification',
    'notification',
    'protocol',
    'protocolMessage',
    'ciphertext',
    'gp2',
    'revoked',
    'call_log',
    'message_history_bundle',
    'senderKeyDistributionMessage'
  ])('classifies %s as a system message for history delivery', (messageType) => {
    expect(isSendGroupHistorySystemMessageType(messageType)).toBe(true);
  });

  it('does not classify real user-visible message types as system messages', () => {
    for (const messageType of ['chat', 'image', 'reaction', 'poll_creation', 'notification_template']) {
      expect(isSendGroupHistorySystemMessageType(messageType)).toBe(false);
    }
  });

  it('does nothing when disabled', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: false },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent())).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('ignores membership requests before admission', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'membership_request' }))).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('sends existing archive documents privately on direct join', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      filename: 'launch-group-archive.pdf',
      messageCount: 12
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'Catch up here.' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ action: 'join' })));

    expect(exportChatArchive).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: 'new@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      skipAuthorization: true
    });
    expect(actions).toEqual([
      {
        type: 'message.sendTextAndDocument',
        chatId: 'new@c.us',
        text: 'Catch up here.',
        file: {
          filename: 'launch-group-archive.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF-archive')
        },
        privateDeliveryFallback: {
          chatId: 'group@g.us',
          mentionedWids: ['new@c.us']
        },
        successAudit: expect.objectContaining({
          action: 'send-group-history.sent',
          metadataJson: expect.objectContaining({ messageCount: 12 })
        }),
        failureAudit: {
          action: 'send-group-history.failed',
          targetJson: expect.any(Object),
          metadataJson: { format: 'pdf' }
        }
      }
    ]);
  });

  it('sends every selected archive format and captions only the first document', async () => {
    const exportChatArchive = vi.fn(async (input: { format: ChatArchiveExportFormat }) => archiveDocument({
      format: input.format
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: {
        enabled: true,
        introText: 'Catch up here.',
        formats: ['html', 'pdf', 'txt', 'json']
      },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ action: 'join' })));

    expect(exportChatArchive.mock.calls.map(([input]) => input.format)).toEqual(['html', 'pdf', 'txt', 'json']);
    expect(actions).toHaveLength(4);
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'message.sendTextAndDocument',
        text: 'Catch up here.',
        file: expect.objectContaining({ filename: 'group-archive.html', mimeType: 'text/html; charset=utf-8' }),
        successAudit: expect.objectContaining({ metadataJson: expect.objectContaining({ format: 'html' }) })
      }),
      expect.not.objectContaining({ text: expect.anything() }),
      expect.not.objectContaining({ text: expect.anything() }),
      expect.not.objectContaining({ text: expect.anything() })
    ]);
    expect(actions.slice(1).map((action) => action.type === 'message.sendTextAndDocument' ? action.file.filename : ''))
      .toEqual(['group-archive.pdf', 'group-archive.txt', 'group-archive.json']);
  });

  it('sends on approved membership requests without sending on request events', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({ action: 'membership_approved' })));

    expect(actions.map((action) => action.type)).toEqual(['message.sendTextAndDocument']);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('honors per-action toggles', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, sendOnAdd: false },
      exportChatArchive
    }));

    await expect(hooks.onParticipantChange?.(participantEvent({ action: 'add' }))).resolves.toBeUndefined();
    expect(exportChatArchive).not.toHaveBeenCalled();
  });

  it('skips configured exempt groups', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, exemptGroupChatIds: ['group@g.us'] },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchive).not.toHaveBeenCalled();
    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'exempt-group' })
    })]);
  });

  it('applies configured history window to exports', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: {
        enabled: true,
        introText: '',
        historyDays: 7
      },
      exportChatArchive
    }));

    await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchive).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: 'new@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      since: new Date('2026-06-30T10:00:00.000Z'),
      skipAuthorization: true
    });
  });

  it('renders group display names in the intro message', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'History for {groupDisplayName}.' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendTextAndDocument',
      chatId: 'new@c.us',
      text: 'History for Launch Group.'
    }));
  });

  it('skips empty archives', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      messageCount: 0,
      messageTypeCounts: {}
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({
        reason: 'empty-archive',
        messageCount: 0,
        recommendation: 'prepare-history'
      })
    })]);
  });

  it('skips archives containing only system messages', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      messageCount: 3,
      messageTypeCounts: {
        e2e_notification: 1,
        group_notification: 1,
        protocol: 1
      }
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({
        reason: 'system-only-archive',
        messageCount: 3,
        sendableMessageCount: 0,
        messageTypeCounts: {
          e2e_notification: 1,
          group_notification: 1,
          protocol: 1
        }
      })
    })]);
  });

  it('skips archives containing only transport placeholders', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      messageCount: 1,
      messageTypeCounts: { text: 1 },
      placeholderMessageTypeCounts: { text: 1 }
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([expect.objectContaining({
      type: 'audit.record',
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({
        reason: 'system-only-archive',
        messageCount: 1,
        sendableMessageCount: 0,
        messageTypeCounts: { text: 1 },
        placeholderMessageTypeCounts: { text: 1 }
      })
    })]);
  });

  it('sends mixed archives containing at least one non-system message', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument({
      messageCount: 3,
      messageTypeCounts: {
        protocol: 2,
        chat: 1
      },
      placeholderMessageTypeCounts: { protocol: 1 }
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendTextAndDocument',
      successAudit: expect.objectContaining({
        metadataJson: expect.objectContaining({
          messageCount: 3,
          sendableMessageCount: 1
        })
      })
    }));
  });

  it('fails open when an exporter does not provide complete message type counts', () => {
    expect(sendableGroupHistoryMessageCount({
      messageCount: 3,
      messageTypeCounts: { protocol: 1 }
    })).toBe(2);
    expect(sendableGroupHistoryMessageCount({ messageCount: 3 })).toBe(3);
  });

  it('skips delivery to the current bot identity', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedWids: ['bot-device@lid'],
      botWid: 'bot@c.us',
      botWids: ['bot@c.us', 'bot-device@lid']
    })));

    expect(exportChatArchive).not.toHaveBeenCalled();
    expect(actions).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'self-recipient' })
    })]);
  });

  it('sends archive documents without applying a plugin size ceiling', async () => {
    const buffer = Buffer.from('%PDF-large');
    const exportChatArchive = vi.fn(async () => archiveDocument({ buffer }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toEqual([
      expect.objectContaining({
        type: 'message.sendTextAndDocument',
        file: expect.objectContaining({ buffer }),
        successAudit: expect.objectContaining({
          action: 'send-group-history.sent',
          metadataJson: expect.objectContaining({ sizeBytes: buffer.length })
        })
      })
    ]);
  });

  it('dedupes duplicate participant events for the same user and group', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.(event));

    expect(first.some((action) => action.type === 'message.sendTextAndDocument')).toBe(true);
    expect(second).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'duplicate-event' })
    })]);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('dedupes duplicate participant delivery across resolved scopes', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.({
      ...event,
      scopeId: 'scope-2'
    }));

    expect(first.some((action) => action.type === 'message.sendTextAndDocument')).toBe(true);
    expect(second).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'duplicate-event' })
    })]);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('uses resolved private recipient aliases for delivery, export, audit, and dedupe', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const resolvePrivateRecipient = vi.fn(async (wid: string) => ({
      originalWid: wid,
      chatId: '351962326736@c.us',
      deliveryChatIds: ['351962326736@c.us', '75570285142027@lid'],
      canonicalWid: '351962326736@c.us',
      aliases: ['351962326736@c.us', '75570285142027@lid'],
      dedupeKey: 'identity:ivo-id',
      identityId: 'ivo-id'
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'Catch up here.' },
      ephemeralStore,
      exportChatArchive,
      resolvePrivateRecipient
    }));

    const first = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedWids: ['75570285142027@lid']
    })));
    const second = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedWids: ['351962326736@c.us']
    })));

    expect(exportChatArchive).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: '351962326736@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      skipAuthorization: true
    });
    expect(first).toEqual([
      expect.objectContaining({
        type: 'message.sendTextAndDocument',
        chatId: '351962326736@c.us',
        text: 'Catch up here.',
        privateDeliveryFallback: {
          chatId: 'group@g.us',
          mentionedWids: ['351962326736@c.us']
        },
        successAudit: expect.objectContaining({
          action: 'send-group-history.sent',
          targetJson: expect.objectContaining({
            userWid: '351962326736@c.us',
            eventUserWid: '75570285142027@lid',
            deliveryChatId: '351962326736@c.us',
            deliveryChatIds: ['351962326736@c.us', '75570285142027@lid'],
            aliases: ['351962326736@c.us', '75570285142027@lid']
          })
        })
      })
    ]);
    expect(second).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'duplicate-event' })
    })]);
    expect(exportChatArchive).toHaveBeenCalledTimes(1);
  });

  it('allows retry after export failure', async () => {
    const exportChatArchive = vi.fn()
      .mockRejectedValueOnce(new Error('export failed'))
      .mockResolvedValueOnce(archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.(event));

    expect(first).toEqual([expect.objectContaining({
      action: 'send-group-history.failed',
      metadataJson: { reason: 'export failed' }
    })]);
    expect(second.some((action) => action.type === 'message.sendTextAndDocument')).toBe(true);
    expect(exportChatArchive).toHaveBeenCalledTimes(2);
  });
});

async function hookActions(value: Promise<PluginAction[] | void> | PluginAction[] | void): Promise<PluginAction[]> {
  return (await value) ?? [];
}

function participantEvent(overrides: Partial<PluginParticipantChangeEvent> = {}): PluginParticipantChangeEvent {
  return {
    pluginId: sendGroupHistoryManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    receivedAt: new Date('2026-07-07T10:00:00.000Z'),
    eventId: 'join-1',
    chatId: 'group@g.us',
    groupDisplayName: 'Launch Group',
    affectedWids: ['new@c.us'],
    action: 'join',
    ...overrides
  };
}

function archiveDocument(overrides: Partial<{
  format: ChatArchiveExportFormat;
  filename: string;
  mimeType: string;
  buffer: Buffer;
  messageCount: number;
  messageTypeCounts: Record<string, number>;
  placeholderMessageTypeCounts: Record<string, number>;
  chatTitle: string;
}> = {}) {
  const format = overrides.format ?? 'pdf';
  return {
    filename: overrides.filename ?? `group-archive.${format}`,
    mimeType: overrides.mimeType ?? archiveMimeType(format),
    buffer: overrides.buffer ?? (format === 'pdf' ? Buffer.from('%PDF-archive') : Buffer.from(`${format}-archive`)),
    messageCount: overrides.messageCount ?? 3,
    messageTypeCounts: overrides.messageTypeCounts ?? { chat: overrides.messageCount ?? 3 },
    placeholderMessageTypeCounts: overrides.placeholderMessageTypeCounts ?? {},
    chatTitle: overrides.chatTitle ?? 'Group',
    format
  };
}

function archiveMimeType(format: ChatArchiveExportFormat): string {
  switch (format) {
    case 'html':
      return 'text/html; charset=utf-8';
    case 'txt':
      return 'text/plain; charset=utf-8';
    case 'json':
      return 'application/json';
    case 'pdf':
      return 'application/pdf';
  }
}
