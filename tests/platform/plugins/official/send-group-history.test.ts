import { describe, expect, it, vi } from 'vitest';
import {
  ChatArchiveExportTooLargeError,
  type ChatArchiveExportFormat
} from '../../../../.cache/official-plugin-tests/send-group-history/node_modules/@wabs/plugin-sdk/dist/chat-archive';
import type { PluginAction } from '../../../../.cache/official-plugin-tests/send-group-history/node_modules/@wabs/plugin-sdk/dist/actions';
import type { PluginParticipantChangeEvent } from '../../../../.cache/official-plugin-tests/send-group-history/node_modules/@wabs/plugin-sdk/dist/hooks';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { pluginParticipantIdentity } from '../../../../src/platform/pluginRuntime/runtime/pluginParticipantIdentity';
import { createSendGroupHistoryHooks } from '../../../../.cache/official-plugin-tests/send-group-history/src/hooks';
import {
  normalizeSendGroupHistoryDocumentSet,
  prepareSendGroupHistoryDocuments
} from '../../../../.cache/official-plugin-tests/send-group-history/src/delivery';
import { sendGroupHistoryManifest } from '../../../../.cache/official-plugin-tests/send-group-history/src/manifest';
import { parseSendGroupHistoryConfig } from '../../../../.cache/official-plugin-tests/send-group-history/src/config';
import {
  isSendGroupHistorySystemMessageType,
  sendableGroupHistoryMessageCount
} from '../../../../.cache/official-plugin-tests/send-group-history/src/systemMessages';
import { historicalHookContext as runtimeContext } from './testUtils';
import { identityAddressResolution } from '../../../identityAddressTestDouble';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../../src/platform/transport/transportFileLoader';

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
    expect(() => parseSendGroupHistoryConfig({ introText: 'History for {roomTitle}.' })).toThrow(/unknown (?:template variable|condition field)/i);
    expect(() => parseSendGroupHistoryConfig({ introText: '{{#if roomTitle}}History{{/if}}' })).toThrow(/unknown (?:template variable|condition field)/i);
    expect(() => parseSendGroupHistoryConfig({ introText: '{{#if hasGroupDisplayName}}History' })).toThrow(/unclosed/i);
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
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      overflowStrategy: 'truncate_oldest',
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
        requiredRemoteChatId: 'new@c.us',
        idempotencyKey: 'send-group-history:join-1:identity:identity:new@c.us:pdf:part:1',
        successAudit: expect.objectContaining({
          action: 'send-group-history.sent',
          metadataJson: expect.objectContaining({ messageCount: 12 })
        }),
        failureAudit: expect.objectContaining({
          action: 'send-group-history.failed',
          targetJson: expect.any(Object),
          metadataJson: expect.objectContaining({ phase: 'send', format: 'pdf' })
        })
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

  it('sends one internally paginated HTML document and uses aggregate sendability', async () => {
    const legacyExport = vi.fn(async () => archiveDocument());
    const exportChatArchiveSet = vi.fn(async (input: { format: ChatArchiveExportFormat }) => {
      const document = archiveDocument({
        format: input.format,
        ...(input.format === 'html'
          ? { messageCount: 3, messageTypeCounts: { protocol: 1, chat: 2 } }
          : {})
      });
      return {
        format: input.format,
        documents: [document],
        messageCount: document.messageCount,
        messageTypeCounts: document.messageTypeCounts,
        placeholderMessageTypeCounts: document.placeholderMessageTypeCounts,
        chatTitle: document.chatTitle
      };
    });
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'Catch up here.', formats: ['html', 'pdf'] },
      exportChatArchive: legacyExport,
      exportChatArchiveSet
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));
    const sends = actions.filter((action) => action.type === 'message.sendTextAndDocument');

    expect(legacyExport).not.toHaveBeenCalled();
    expect(sends.map((action) => action.file.filename)).toEqual([
      'group-archive.html',
      'group-archive.pdf'
    ]);
    expect(sends[0]).toEqual(expect.objectContaining({
      text: 'Catch up here.',
      idempotencyKey: expect.stringContaining('join-1'),
      successAudit: expect.objectContaining({
        metadataJson: expect.objectContaining({
          archiveSetMessageCount: 3,
          documentCount: 1,
          sendableMessageCount: 2
        })
      })
    }));
    expect(sends.slice(1)).toEqual([expect.not.objectContaining({ text: expect.anything() })]);
    expect(sends.map((action) => action.idempotencyKey)).toEqual([
      expect.stringMatching(/:html:part:1$/),
      expect.stringMatching(/:pdf:part:1$/)
    ]);
    expect(sends.every((action) => !('abortBatchOnFailure' in action))).toBe(true);
  });

  it('sends one newest-preserving partial document and audits its explicit coverage', async () => {
    const partial = archiveDocument({
      format: 'html',
      filename: 'group-archive-partial.html',
      messageCount: 2
    });
    const coverage = {
      completeness: 'partial' as const,
      totalMessageCount: 5,
      includedMessageCount: 2,
      omittedMessageCount: 3,
      includedRange: {
        firstMessageAt: new Date('2026-07-04T00:00:00.000Z'),
        lastMessageAt: new Date('2026-07-05T00:00:00.000Z')
      },
      omittedRange: {
        firstMessageAt: new Date('2026-07-01T00:00:00.000Z'),
        lastMessageAt: new Date('2026-07-03T00:00:00.000Z')
      },
      overflowStrategy: 'truncate_oldest' as const
    };
    const exportChatArchiveSet = vi.fn(async () => ({
      format: 'html' as const,
      documents: [{ ...partial, coverage }],
      messageCount: 2,
      messageTypeCounts: { chat: 2 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Group',
      coverage
    }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, formats: ['html'], introText: '' },
      exportChatArchiveSet
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchiveSet).toHaveBeenCalledWith(expect.objectContaining({
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      overflowStrategy: 'truncate_oldest'
    }));
    const sends = actions.filter((action) => action.type === 'message.sendTextAndDocument');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual(expect.objectContaining({
      file: expect.objectContaining({ filename: 'group-archive-partial.html' }),
      successAudit: expect.objectContaining({
        metadataJson: expect.objectContaining({
          archiveCompleteness: 'partial',
          archiveTotalMessageCount: 5,
          archiveIncludedMessageCount: 2,
          archiveOmittedMessageCount: 3,
          archiveIncludedFirstMessageAt: '2026-07-04T00:00:00.000Z',
          archiveOmittedLastMessageAt: '2026-07-03T00:00:00.000Z',
          archiveOverflowStrategy: 'truncate_oldest'
        })
      })
    }));
  });

  it('rejects a legacy multipart exporter set and continues with later formats', async () => {
    const preparation = await prepareSendGroupHistoryDocuments({
      formats: ['html', 'pdf'],
      maxBytes: 15,
      exportFormatSet: async (input: ChatArchiveExportFormat) => {
        const format = input;
        const document = archiveDocument({ format, buffer: Buffer.from('pdf') });
        if (format !== 'html') {
          return {
            format,
            documents: [document],
            messageCount: document.messageCount,
            messageTypeCounts: document.messageTypeCounts,
            placeholderMessageTypeCounts: document.placeholderMessageTypeCounts,
            chatTitle: document.chatTitle
          };
        }
        return {
          format: 'html' as const,
          documents: [
            {
              ...archiveDocument({ format: 'html', filename: 'group-archive-part-001-of-002.html' }),
              part: archivePart(1, 2, '2026-07-01T00:00:00.000Z', '2026-07-01T23:00:00.000Z')
            },
            {
              ...archiveDocument({
                format: 'html',
                filename: 'group-archive-part-002-of-002.html',
                buffer: Buffer.from('more than ten bytes')
              }),
              part: archivePart(2, 2, '2026-07-02T00:00:00.000Z', '2026-07-03T00:00:00.000Z')
            }
          ],
          messageCount: 6,
          messageTypeCounts: { chat: 6 },
          placeholderMessageTypeCounts: {},
          chatTitle: 'Group'
        };
      }
    });

    expect(preparation.documents.map((document) => document.filename)).toEqual(['group-archive.pdf']);
    expect(preparation.omissions).toContainEqual(expect.objectContaining({
      status: 'failed',
      phase: 'export',
      format: 'html',
      filename: null,
      reason: 'Archive exporter returned multiple html documents; Send History allows one document per format.'
    }));
  });

  it('normalizes one document and rejects multipart exporter sets or metadata', () => {
    const validSet = multipartArchiveDocumentSet();
    expect(() => normalizeSendGroupHistoryDocumentSet('html', validSet))
      .toThrow('multiple html documents');

    const document = archiveDocument({ format: 'html' });
    const single = {
      format: 'html' as const,
      documents: [document],
      messageCount: document.messageCount,
      chatTitle: document.chatTitle
    };
    const normalized = normalizeSendGroupHistoryDocumentSet('html', single);
    expect(normalized.documents).toEqual([document]);
    expect(normalized.messageTypeCounts).toEqual({ chat: 3 });
    expect(normalized.placeholderMessageTypeCounts).toEqual({});

    expect(() => normalizeSendGroupHistoryDocumentSet('html', {
      ...single,
      documents: [{ ...document, part: archivePart(1, 2, '2026-07-01T00:00:00.000Z', '2026-07-02T00:00:00.000Z') }]
    })).toThrow('multipart metadata for single-file html history');
    expect(() => normalizeSendGroupHistoryDocumentSet('html', {
      ...single,
      documents: [{ ...document, chatTitle: 'Other group' }]
    })).toThrow('mismatched html chat titles');
    expect(() => normalizeSendGroupHistoryDocumentSet('html', {
      ...single,
      messageCount: 4
    })).toThrow('inconsistent html archive-set message count');
    expect(() => normalizeSendGroupHistoryDocumentSet('html', {
      ...single,
      messageTypeCounts: { protocol: 3 }
    })).toThrow('inconsistent html archive-set message-type counts');
  });

  it('omits oversized HTML, continues with PDF, and moves the localized caption', async () => {
    const exportChatArchive = vi.fn(async (input: { format: ChatArchiveExportFormat }) => {
      if (input.format === 'html') {
        throw archiveTooLargeError('html', 441 * 1024 * 1024);
      }
      return archiveDocument({ format: input.format });
    });
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: {
        enabled: true,
        introText: 'HTML and PDF history follows.',
        formats: ['html', 'pdf']
      },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchive.mock.calls.map(([input]) => input.format)).toEqual(['html', 'pdf']);
    expect(actions).toEqual([
      expect.objectContaining({
        type: 'audit.record',
        action: 'send-group-history.skipped',
        metadataJson: {
          reason: 'archive-document-too-large',
          phase: 'preflight',
          format: 'html',
          filename: 'group-archive.html',
          sizeBytes: 441 * 1024 * 1024,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
          messageCount: 3
        }
      }),
      expect.objectContaining({
        type: 'message.sendTextAndDocument',
        file: expect.objectContaining({ filename: 'group-archive.pdf' }),
        text: 'HTML and PDF history follows.\n\nSome requested archive formats were omitted because they could not be prepared or exceeded the delivery limit: HTML.'
      })
    ]);
  });

  it('continues past oversized middle and last formats in configured order', async () => {
    const exportChatArchive = vi.fn(async (input: { format: ChatArchiveExportFormat }) => {
      if (input.format === 'html') {
        throw archiveTooLargeError('html', OUTBOUND_DOCUMENT_MAX_BYTES + 1);
      }
      if (input.format === 'json') {
        throw archiveTooLargeError('json', OUTBOUND_DOCUMENT_MAX_BYTES + 1);
      }
      return archiveDocument({ format: input.format });
    });
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: {
        enabled: true,
        introText: '',
        formats: ['pdf', 'html', 'txt', 'json']
      },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));
    const sends = actions.filter((action) => action.type === 'message.sendTextAndDocument');

    expect(exportChatArchive.mock.calls.map(([input]) => input.format)).toEqual(['pdf', 'html', 'txt', 'json']);
    expect(sends.map((action) => action.file.filename)).toEqual(['group-archive.pdf', 'group-archive.txt']);
    expect(sends[0]).toEqual(expect.objectContaining({
      text: 'Some requested archive formats were omitted because they could not be prepared or exceeded the delivery limit: HTML, JSON.'
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({
        phase: 'preflight',
        format: 'html',
        reason: 'archive-document-too-large'
      })
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({
        phase: 'preflight',
        format: 'json',
        reason: 'archive-document-too-large'
      })
    }));
  });

  it('continues after an independent format export failure', async () => {
    const exportChatArchive = vi.fn(async (input: { format: ChatArchiveExportFormat }) => {
      if (input.format === 'html') {
        throw new Error('HTML renderer unavailable');
      }
      return archiveDocument({ format: input.format });
    });
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '', formats: ['html', 'pdf'] },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchive.mock.calls.map(([input]) => input.format)).toEqual(['html', 'pdf']);
    expect(actions).toContainEqual(expect.objectContaining({
      action: 'send-group-history.failed',
      metadataJson: expect.objectContaining({ phase: 'export', format: 'html', reason: 'HTML renderer unavailable' })
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendTextAndDocument',
      file: expect.objectContaining({ filename: 'group-archive.pdf' })
    }));
  });

  it('keeps the dedupe marker when every configured format is oversized', async () => {
    const exportChatArchive = vi.fn(async (input: { format: ChatArchiveExportFormat }) => {
      throw archiveTooLargeError(input.format, OUTBOUND_DOCUMENT_MAX_BYTES + 1);
    });
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, formats: ['html', 'pdf'] },
      ephemeralStore,
      exportChatArchive
    }));
    const event = participantEvent();

    const first = await hookActions(hooks.onParticipantChange?.(event));
    const second = await hookActions(hooks.onParticipantChange?.(event));

    expect(first.filter((action) => action.type === 'message.sendTextAndDocument')).toHaveLength(0);
    expect(first.filter((action) => action.type === 'audit.record')).toHaveLength(2);
    expect(second).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'duplicate-event' })
    })]);
    expect(exportChatArchive).toHaveBeenCalledTimes(2);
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
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      overflowStrategy: 'truncate_oldest',
      skipAuthorization: true
    });
  });

  it('renders group display names in the intro message', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'History {2026} for {groupDisplayName}.' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendTextAndDocument',
      chatId: 'new@c.us',
      text: 'History {2026} for Launch Group.'
    }));
  });

  it('renders conditional intro branches and suppresses empty optional captions', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const conditionalText = '{{#if hasGroupDisplayName}}History for {groupDisplayName}.{{else}}Group history.{{/if}}';
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: conditionalText },
      exportChatArchive
    }));

    const named = await hookActions(hooks.onParticipantChange?.(participantEvent()));
    const unnamed = await hookActions(hooks.onParticipantChange?.(participantEvent({
      eventId: 'join-2',
      groupDisplayName: undefined,
      affectedIdentities: [participantIdentity('other@c.us')]
    })));

    expect(named).toContainEqual(expect.objectContaining({ text: 'History for Launch Group.' }));
    expect(unnamed).toContainEqual(expect.objectContaining({ text: 'Group history.' }));

    const suppressingHooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '{{#if hasGroupDisplayName}}Named history.{{/if}}' },
      exportChatArchive
    }));
    const suppressed = await hookActions(suppressingHooks.onParticipantChange?.(participantEvent({
      eventId: 'join-3',
      groupDisplayName: undefined,
      affectedIdentities: [participantIdentity('third@c.us')]
    })));
    const delivery = suppressed.find((action) => action.type === 'message.sendTextAndDocument');
    expect(delivery).toEqual(expect.objectContaining({ type: 'message.sendTextAndDocument' }));
    expect(delivery).not.toHaveProperty('text');
  });

  it('continues automatic document delivery when a localized caption template is malformed', async () => {
    const context = runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true },
      exportChatArchive: vi.fn(async () => archiveDocument())
    });
    vi.spyOn(context.i18n, 'translatorForIdentity').mockResolvedValue((key) => (
      key === 'official.send-group-history.introText'
        ? '{{#if hasGroupDisplayName}}Broken'
        : key
    ));
    const actions = await hookActions(createSendGroupHistoryHooks(context).onParticipantChange?.(participantEvent()));

    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'send-group-history.caption_skipped',
      metadataJson: { reason: 'template-invalid' }
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendTextAndDocument',
      file: expect.objectContaining({ filename: 'group-archive.pdf' })
    }));
    expect(actions.find((action) => action.type === 'message.sendTextAndDocument')).not.toHaveProperty('text');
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
      affectedIdentities: [participantIdentity(
        'bot-device@lid',
        ['bot@c.us', 'bot-device@lid'],
        'bot@c.us'
      )],
      botIdentityIds: [participantIdentity(
        'bot@c.us',
        ['bot@c.us', 'bot-device@lid'],
        'bot@c.us'
      ).identityId]
    })));

    expect(exportChatArchive).not.toHaveBeenCalled();
    expect(actions).toEqual([expect.objectContaining({
      action: 'send-group-history.skipped',
      metadataJson: expect.objectContaining({ reason: 'self-recipient' })
    })]);
  });

  it('passes the platform document ceiling to archive export', async () => {
    const buffer = Buffer.from('%PDF-bounded');
    const exportChatArchive = vi.fn(async () => archiveDocument({ buffer }));
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: '' },
      exportChatArchive
    }));

    const actions = await hookActions(hooks.onParticipantChange?.(participantEvent()));

    expect(exportChatArchive).toHaveBeenCalledWith(expect.objectContaining({
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    }));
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

  it('uses the boundary-resolved identity for delivery, export, audit, and dedupe', async () => {
    const exportChatArchive = vi.fn(async () => archiveDocument());
    const ephemeralStore = new MemoryPluginEphemeralStore(sendGroupHistoryManifest.pluginId);
    const hooks = createSendGroupHistoryHooks(runtimeContext({
      pluginId: sendGroupHistoryManifest.pluginId,
      manifest: sendGroupHistoryManifest,
      config: { enabled: true, introText: 'Catch up here.' },
      ephemeralStore,
      exportChatArchive
    }));

    const first = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity(
        '10000000000027@lid',
        ['351999000104@c.us', '10000000000027@lid'],
        '10000000000027@lid'
      )]
    })));
    const second = await hookActions(hooks.onParticipantChange?.(participantEvent({
      affectedIdentities: [participantIdentity(
        '351999000104@c.us',
        ['351999000104@c.us', '10000000000027@lid'],
        '10000000000027@lid'
      )]
    })));

    expect(exportChatArchive).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      actorWid: '351999000104@c.us',
      chatId: 'group@g.us',
      format: 'pdf',
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      overflowStrategy: 'truncate_oldest',
      skipAuthorization: true
    });
    expect(first).toEqual([
      expect.objectContaining({
        type: 'message.sendTextAndDocument',
        chatId: '10000000000027@lid',
        requiredRemoteChatId: '10000000000027@lid',
        text: 'Catch up here.',
        successAudit: expect.objectContaining({
          action: 'send-group-history.sent',
          targetJson: expect.objectContaining({
            userWid: '351999000104@c.us',
            sourceWid: '10000000000027@lid',
            deliveryChatId: '10000000000027@lid',
            identityId: 'identity:351999000104@c.us'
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
      metadataJson: expect.objectContaining({
        reason: 'export failed',
        phase: 'export',
        format: 'pdf'
      })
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
    affectedIdentities: [participantIdentity('new@c.us')],
    botIdentityIds: [],
    action: 'join',
    ...overrides
  };
}

function participantIdentity(wid: string, aliases: string[] = [wid], deliveryChatId = aliases[0] ?? wid) {
  return pluginParticipantIdentity(identityAddressResolution(wid, aliases, deliveryChatId));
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

function archivePart(partNumber: number, partCount: number, first: string, last: string) {
  return {
    partNumber,
    partCount,
    firstMessageAt: new Date(first),
    lastMessageAt: new Date(last)
  };
}

function multipartArchiveDocumentSet() {
  const first = {
    ...archiveDocument({
      format: 'html',
      filename: 'group-archive-part-001-of-002.html',
      messageCount: 1,
      messageTypeCounts: { protocol: 1 }
    }),
    part: archivePart(1, 2, '2026-07-02T00:00:00.000Z', '2026-07-03T00:00:00.000Z')
  };
  const second = {
    ...archiveDocument({
      format: 'html',
      filename: 'group-archive-part-002-of-002.html',
      messageCount: 2,
      messageTypeCounts: { chat: 2 }
    }),
    part: archivePart(2, 2, '2026-07-01T00:00:00.000Z', '2026-07-01T23:00:00.000Z')
  };
  return {
    format: 'html' as const,
    documents: [first, second],
    messageCount: 3,
    messageTypeCounts: { protocol: 1, chat: 2 },
    placeholderMessageTypeCounts: {},
    chatTitle: 'Group'
  };
}

function archiveTooLargeError(format: ChatArchiveExportFormat, sizeBytes: number): ChatArchiveExportTooLargeError {
  return new ChatArchiveExportTooLargeError({
    filename: `group-archive.${format}`,
    mimeType: archiveMimeType(format),
    sizeBytes,
    maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
    messageCount: 3,
    chatTitle: 'Group',
    format
  });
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
