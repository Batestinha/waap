// Generate a real, self-contained exporter document for the Platform browser test.
// npx tsx tests/fixtures/chatArchiveWebHtml.ts /tmp/chatarchive-rich-fixture.html
import { writeFile } from 'node:fs/promises';
import { ChatArchiveExportService } from '../../src/platform/chatArchive/chatArchiveExportService';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
const media = { id: 'media1', mimeType: 'image/png', filename: 'photo.png', sizeBytes: png.length, hasBinary: true,
  retentionClass: 'INDEFINITE', storedAt: new Date('2026-09-18T10:00:00.000Z') };
const exporter = new ChatArchiveExportService({ getMediaDownload: async () => ({ buffer: png, media }) } as never, {} as never);
async function main() {
  const deferredMedia = process.argv[3] === 'deferred';
  const document = await exporter.exportAuthorizedMessages({ chatId: 'chat1', chatTitle: 'Retired expedition', format: 'html', presentation: 'embedded', deferredMedia, messages: [
    { searchDocumentId: 'message1', waMessageId: 'message1', waMsgId: 'message1', chatId: 'chat1',
      authorIdentity: { identityId: 'alex', displayName: 'Alex', wids: [], lids: [], aliases: [] },
      fromMe: false, timestamp: new Date('2026-09-18T10:00:00.000Z'), messageType: 'chat', bodyText: 'Our retained conversation',
      hasMedia: true, media: [media], mentions: [], reactions: [] },
    { searchDocumentId: 'message2', waMessageId: 'message2', waMsgId: 'message2', chatId: 'chat1',
      authorIdentity: { identityId: 'bot', displayName: 'Topo & Maré', wids: [], lids: [], aliases: [] },
      fromMe: true, timestamp: new Date('2026-09-18T11:00:00.000Z'), messageType: 'chat',
      bodyText: '<script>window.parent.archiveInjection = true</script>', hasMedia: false, media: [], mentions: [], reactions: [] },
    ...(deferredMedia ? [{ searchDocumentId: 'message3', waMessageId: 'message3', waMsgId: 'message3', chatId: 'chat1',
      authorIdentity: { identityId: 'alex', displayName: 'Alex', wids: [], lids: [], aliases: [] }, fromMe: false,
      timestamp: new Date('2026-09-18T09:00:00.000Z'), messageType: 'video', bodyText: 'A clip', hasMedia: true,
      media: [{ ...media, id: 'video1', filename: 'clip.mp4', mimeType: 'video/mp4' }], mentions: [], reactions: [] }] : []),
  ] });
  if (!process.argv[2]) throw new Error('Expected output filename');
  await writeFile(process.argv[2], document.buffer);
}
void main();
