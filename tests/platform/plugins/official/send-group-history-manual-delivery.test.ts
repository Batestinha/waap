import { describe, expect, it, vi } from 'vitest';
import {
  ChatArchiveExportTooLargeError,
  type ChatArchiveExportFormat,
  type ChatArchiveExportInput
} from '../../../../src/platform/chatArchive';
import type { AuditLogger } from '../../../../src/platform/audit/auditLog';
import type { TranslateFn } from '../../../../src/platform/i18n';
import { TransportFileTooLargeError } from '../../../../src/platform/transport/transportErrors';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../../src/platform/transport/transportFileLoader';
import { parseSendGroupHistoryConfig } from '../../../../src/plugins/official/send-group-history/config';
import { deliverConfiguredGroupHistoryManually } from '../../../../src/runtime/accountRuntime/sendGroupHistoryManualDelivery';
import { IdentityAddressTestDouble } from '../../../identityAddressTestDouble';
import { MockTransportAdapter } from '../../../support/transportTypes';

describe('send-group-history manual delivery', () => {
  it('returns partial results when an oversized format is followed by an eligible format', async () => {
    const transport = new MockTransportAdapter();
    const sendDocument = vi.spyOn(transport, 'sendDocument');
    const auditRecord = vi.fn<AuditLogger['record']>(async () => undefined);
    const audit: AuditLogger = { record: auditRecord };
    const exportChat = vi.fn(async (input: ChatArchiveExportInput) => {
      const format = input.format ?? 'pdf';
      if (format === 'html') {
        throw tooLargeError('html', 441 * 1024 * 1024);
      }
      return archiveDocument(format);
    });

    const result = await deliverConfiguredGroupHistoryManually({
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      recipientWids: ['new@c.us'],
      config: parseSendGroupHistoryConfig({
        enabled: true,
        formats: ['html', 'pdf'],
        introText: 'HTML and PDF history follows.'
      }),
      i18n: { translatorForIdentity: vi.fn(async () => omissionTranslator()) },
      transport,
      chatArchiveExporter: { exportChat },
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'new@c.us' }]),
      audit,
      now: new Date('2026-07-07T10:00:00.000Z')
    });

    expect(exportChat.mock.calls.map(([input]) => input.format)).toEqual(['html', 'pdf']);
    expect(sendDocument).toHaveBeenCalledTimes(1);
    expect(sendDocument).toHaveBeenCalledWith(
      'new@c.us',
      expect.objectContaining({ filename: 'group-archive.pdf' }),
      expect.objectContaining({
        caption: 'HTML and PDF history follows.\n\nOmitted: HTML',
        waitForServerAck: true
      })
    );
    expect(result).toMatchObject({
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      formats: ['html', 'pdf'],
      results: [
        {
          omitted: true,
          status: 'too_large',
          reason: 'archive-document-too-large',
          phase: 'preflight',
          format: 'html',
          sizeBytes: 441 * 1024 * 1024,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
        },
        {
          format: 'pdf',
          filename: 'group-archive.pdf',
          messageCount: 3
        }
      ]
    });
    expect(auditRecord.mock.calls.map(([entry]) => entry.action)).toEqual([
      'send-group-history.manual_skipped',
      'send-group-history.manual_sent'
    ]);
  });

  it('records a stable oversized reason if the transport rejects during send', async () => {
    const transport = new MockTransportAdapter();
    vi.spyOn(transport, 'sendDocument').mockRejectedValue(new TransportFileTooLargeError({
      filename: 'group-archive.pdf',
      operation: 'sendDocument',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    }));
    const auditRecord = vi.fn<AuditLogger['record']>(async () => undefined);
    const audit: AuditLogger = { record: auditRecord };

    const result = await deliverConfiguredGroupHistoryManually({
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      recipientWids: ['new@c.us'],
      config: parseSendGroupHistoryConfig({ enabled: true, formats: ['pdf'], introText: '' }),
      i18n: { translatorForIdentity: vi.fn(async () => ((key: string) => key)) },
      transport,
      chatArchiveExporter: { exportChat: vi.fn(async () => archiveDocument('pdf')) },
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'new@c.us' }]),
      audit
    });

    expect(result).toMatchObject({
      results: [{
        omitted: true,
        status: 'too_large',
        reason: 'archive-document-too-large',
        phase: 'send',
        format: 'pdf',
        filename: 'group-archive.pdf',
        sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
        maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
        messageCount: 3
      }]
    });
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.manual_skipped',
      metadataJson: expect.objectContaining({
        reason: 'archive-document-too-large',
        phase: 'send'
      })
    }));
  });

  it('delivers paginated HTML in chronological order with one caption and aggregate audit metadata', async () => {
    const transport = new MockTransportAdapter();
    const sendDocument = vi.spyOn(transport, 'sendDocument');
    const auditRecord = vi.fn<AuditLogger['record']>(async () => undefined);
    const legacyExport = vi.fn(async () => archiveDocument('html'));
    const first = {
      ...archiveDocument('html'),
      filename: 'group-archive-part-001-of-002.html',
      messageCount: 1,
      messageTypeCounts: { protocol: 1 },
      part: archivePart(1, 2, '2026-07-01T00:00:00.000Z', '2026-07-01T23:00:00.000Z')
    };
    const second = {
      ...archiveDocument('html'),
      filename: 'group-archive-part-002-of-002.html',
      messageCount: 2,
      messageTypeCounts: { chat: 2 },
      part: archivePart(2, 2, '2026-07-02T00:00:00.000Z', '2026-07-03T00:00:00.000Z')
    };
    const exportChatSet = vi.fn(async () => ({
      format: 'html' as const,
      documents: [second, first],
      messageCount: 3,
      messageTypeCounts: { protocol: 1, chat: 2 },
      placeholderMessageTypeCounts: {},
      chatTitle: 'Group'
    }));

    const result = await deliverConfiguredGroupHistoryManually({
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      recipientWids: ['new@c.us'],
      config: parseSendGroupHistoryConfig({ enabled: true, formats: ['html'], introText: 'Catch up.' }),
      i18n: { translatorForIdentity: vi.fn(async () => omissionTranslator()) },
      transport,
      chatArchiveExporter: { exportChat: legacyExport, exportChatSet },
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'new@c.us' }]),
      audit: { record: auditRecord }
    });

    expect(legacyExport).not.toHaveBeenCalled();
    expect(sendDocument.mock.calls.map(([, file]) => file.filename)).toEqual([
      'group-archive-part-001-of-002.html',
      'group-archive-part-002-of-002.html'
    ]);
    expect(sendDocument.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ caption: 'Catch up.' }));
    expect(sendDocument.mock.calls[1]?.[2]).not.toHaveProperty('caption');
    expect(result).toMatchObject({
      results: [
        expect.objectContaining({
          partNumber: 1,
          partCount: 2,
          archiveSetMessageCount: 3,
          documentCount: 2,
          sendableMessageCount: 2
        }),
        expect.objectContaining({ partNumber: 2, partCount: 2 })
      ]
    });
    expect(auditRecord).toHaveBeenCalledWith(expect.objectContaining({
      action: 'send-group-history.manual_sent',
      metadataJson: expect.objectContaining({
        archiveSetMessageCount: 3,
        documentCount: 2,
        sendableMessageCount: 2
      })
    }));
  });

  it('stops a failed multipart format, continues later formats, and preserves the caption', async () => {
    const transport = new MockTransportAdapter();
    const originalSendDocument = transport.sendDocument.bind(transport);
    const sendDocument = vi.spyOn(transport, 'sendDocument')
      .mockRejectedValueOnce(new Error('first HTML part failed'))
      .mockImplementation(originalSendDocument);
    const auditRecord = vi.fn<AuditLogger['record']>(async () => undefined);
    const exportChatSet = vi.fn(async (input: ChatArchiveExportInput) => {
      const format = input.format ?? 'pdf';
      if (format === 'html') {
        const first = {
          ...archiveDocument('html'),
          filename: 'group-archive-part-001-of-002.html',
          part: archivePart(1, 2, '2026-07-01T00:00:00.000Z', '2026-07-01T23:00:00.000Z')
        };
        const second = {
          ...archiveDocument('html'),
          filename: 'group-archive-part-002-of-002.html',
          part: archivePart(2, 2, '2026-07-02T00:00:00.000Z', '2026-07-03T00:00:00.000Z')
        };
        return {
          format: 'html' as const,
          documents: [first, second],
          messageCount: 6,
          messageTypeCounts: { chat: 6 },
          placeholderMessageTypeCounts: {},
          chatTitle: 'Group'
        };
      }
      const document = archiveDocument(format);
      return {
        format,
        documents: [document],
        messageCount: document.messageCount,
        messageTypeCounts: document.messageTypeCounts,
        placeholderMessageTypeCounts: document.placeholderMessageTypeCounts,
        chatTitle: document.chatTitle
      };
    });

    const result = await deliverConfiguredGroupHistoryManually({
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      recipientWids: ['new@c.us'],
      config: parseSendGroupHistoryConfig({
        enabled: true,
        formats: ['html', 'pdf'],
        introText: 'Catch up.'
      }),
      i18n: { translatorForIdentity: vi.fn(async () => omissionTranslator()) },
      transport,
      chatArchiveExporter: {
        exportChat: vi.fn(async (input) => archiveDocument(input.format ?? 'pdf')),
        exportChatSet
      },
      identityAddresses: new IdentityAddressTestDouble([{ wid: 'new@c.us' }]),
      audit: { record: auditRecord }
    });

    expect(sendDocument.mock.calls.map(([, file]) => file.filename)).toEqual([
      'group-archive-part-001-of-002.html',
      'group-archive.pdf'
    ]);
    expect(sendDocument.mock.calls[1]?.[2]).toEqual(expect.objectContaining({ caption: 'Catch up.' }));
    expect(result).toMatchObject({
      results: [
        expect.objectContaining({
          failed: true,
          format: 'html',
          partNumber: 1,
          reason: 'first HTML part failed'
        }),
        expect.objectContaining({ format: 'pdf', filename: 'group-archive.pdf' })
      ]
    });
  });
});

function omissionTranslator(): TranslateFn {
  return (key, params) => key === 'official.send-group-history.omittedFormatsNotice'
    ? `Omitted: ${String(params?.formats)}`
    : 'Here is the archived history for this group.';
}

function archiveDocument(format: ChatArchiveExportFormat) {
  return {
    filename: `group-archive.${format}`,
    mimeType: mimeType(format),
    buffer: Buffer.from(format === 'pdf' ? '%PDF-ready' : `${format}-ready`),
    messageCount: 3,
    messageTypeCounts: { chat: 3 },
    placeholderMessageTypeCounts: {},
    chatTitle: 'Group',
    format
  };
}

function tooLargeError(format: ChatArchiveExportFormat, sizeBytes: number): ChatArchiveExportTooLargeError {
  return new ChatArchiveExportTooLargeError({
    filename: `group-archive.${format}`,
    mimeType: mimeType(format),
    sizeBytes,
    maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
    messageCount: 3,
    chatTitle: 'Group',
    format
  });
}

function mimeType(format: ChatArchiveExportFormat): string {
  switch (format) {
    case 'html': return 'text/html; charset=utf-8';
    case 'txt': return 'text/plain; charset=utf-8';
    case 'json': return 'application/json';
    case 'pdf': return 'application/pdf';
  }
}

function archivePart(partNumber: number, partCount: number, first: string, last: string) {
  return {
    partNumber,
    partCount,
    firstMessageAt: new Date(first),
    lastMessageAt: new Date(last)
  };
}
