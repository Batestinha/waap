import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { OpenAiAssistantModel } from '../src/platform/nlAssistant/model';
import { runAssistant } from '../src/platform/nlAssistant/assistant';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { buildAssistantContext } from '../src/platform/nlAssistant/context';
import { parseAssistantReplyDelivery } from '../src/platform/nlAssistant/replyDelivery';
import {
  AssistantReplyDeliveryError, assistantReplyDeliveryActions, createAssistantReplyMediaSource, describeSticker, sendAssistantReplyDelivery,
  type AssistantReplyMediaSource
} from '../src/platform/nlAssistant/replyMedia';

const FAVORITE = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

/** A WebP container with an animation chunk and WhatsApp's sticker EXIF JSON. */
function taggedWebp(emojis: string[], animated = false): Buffer {
  const chunk = (fourCc: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    return Buffer.concat([Buffer.from(fourCc, 'ascii'), size, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const exif = Buffer.concat([Buffer.from('II*\0\x08\0\0\0', 'binary'), Buffer.from(JSON.stringify({ 'sticker-pack-id': 'x', emojis }), 'utf8')]);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunk('VP8X', Buffer.alloc(10)),
    ...(animated ? [chunk('ANIM', Buffer.alloc(6))] : []), chunk('EXIF', exif)]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), size, body]);
}

const jpeg = () => sharp({ create: { width: 80, height: 40, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer();

function source(overrides: Partial<AssistantReplyMediaSource> = {}): AssistantReplyMediaSource {
  return {
    favoriteSticker: vi.fn(async (id: string) => {
      if (id !== FAVORITE && id !== OTHER) throw new Error('not a favourite');
      return { buffer: await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).webp().toBuffer(), mimeType: 'image/webp' };
    }),
    messageMedia: vi.fn(async () => undefined),
    ...overrides
  };
}

const base = { chatId: 'group@g.us', answeredMessageId: 'asked', quotedMessageId: 'quoted', idempotencyKey: 'assistant:delivery:asked' };

describe('the assistant reply’s native message', () => {
  it('accepts the declared kinds and never an event card', () => {
    expect(parseAssistantReplyDelivery(JSON.stringify({ kind: 'poll', question: 'Saturday?', options: ['Sintra', 'Cascais'] })))
      .toEqual({ kind: 'poll', question: 'Saturday?', options: ['Sintra', 'Cascais'], multipleAnswers: false });
    expect(parseAssistantReplyDelivery(JSON.stringify({ kind: 'event', title: 'Climb', startsAt: '2026-12-12T09:00:00Z' }))).toBeUndefined();
    expect(parseAssistantReplyDelivery(JSON.stringify({ kind: 'poll', question: 'Saturday?', options: ['Sintra', 'sintra'] }))).toBeUndefined();
    expect(parseAssistantReplyDelivery('{not json')).toBeUndefined();
    expect(parseAssistantReplyDelivery(null)).toBeUndefined();
  });

  it('reads a sticker’s emoji tags and whether it is animated', () => {
    expect(describeSticker(taggedWebp(['😂', '🤣']))).toEqual({ emojis: ['😂', '🤣'], animated: false });
    expect(describeSticker(taggedWebp(['🧗'], true))).toEqual({ emojis: ['🧗'], animated: true });
    expect(describeSticker(Buffer.from('not a webp'))).toEqual({ emojis: [], animated: false });
  });

  it('builds a poll, a written file and a favourite sticker as paced plugin actions', async () => {
    expect(await assistantReplyDeliveryActions({ ...base, delivery: { kind: 'poll', question: 'Saturday?', options: ['Sintra', 'Cascais'], multipleAnswers: true } }))
      .toEqual([{ type: 'message.sendPoll', chatId: 'group@g.us', question: 'Saturday?', options: ['Sintra', 'Cascais'], allowMultipleAnswers: true }]);
    const [file] = await assistantReplyDeliveryActions({ ...base, delivery: { kind: 'file', format: 'csv', name: 'Climbs.txt', content: 'crag,grade\nSintra,6a\n' } });
    expect(file).toMatchObject({ type: 'message.sendDocument', chatId: 'group@g.us', requiredRemoteChatId: 'group@g.us',
      idempotencyKey: 'assistant:delivery:asked', file: { filename: 'Climbs.csv', mimeType: 'text/csv' } });
    expect((file as { file: { buffer: Buffer } }).file.buffer.toString('utf8')).toBe('crag,grade\nSintra,6a\n');
    const media = source();
    const [sticker] = await assistantReplyDeliveryActions({ ...base, source: media, delivery: { kind: 'sticker', favoriteId: FAVORITE } });
    expect(sticker).toMatchObject({ type: 'message.sendSticker', file: { mimeType: 'image/webp' } });
    await expect(assistantReplyDeliveryActions({ ...base, source: media, delivery: { kind: 'sticker', favoriteId: 'c'.repeat(64) } }))
      .rejects.toMatchObject({ reason: 'not_found' });
    const [pack] = await assistantReplyDeliveryActions({ ...base, source: media, delivery: { kind: 'sticker_pack', name: 'Crag mood', favoriteIds: [FAVORITE, OTHER] } });
    expect(pack).toMatchObject({ type: 'message.sendStickerPack', pack: { name: 'Crag mood', stickers: [{ file: { mimeType: 'image/webp' } }, {}] } });
    expect((pack as { pack: { id: string } }).pack.id).toMatch(/^assistant-[a-f0-9]{24}$/);
  });

  it('makes a 512x512 WebP sticker from a photo in the conversation, and refuses a video', async () => {
    const photo = await jpeg();
    const messageMedia = vi.fn(async ({ messageId }: { messageId: string }) => messageId === 'video'
      ? { buffer: Buffer.from('x'), mimeType: 'video/mp4', kind: 'video' as const }
      : { buffer: photo, mimeType: 'image/jpeg', kind: 'image' as const });
    const [sticker] = await assistantReplyDeliveryActions({ ...base, source: source({ messageMedia }), delivery: { kind: 'make_sticker', messageId: 'quoted' } });
    expect(messageMedia).toHaveBeenLastCalledWith({ chatId: 'group@g.us', messageId: 'quoted', live: true });
    const made = (sticker as { file: { buffer: Buffer } }).file.buffer;
    expect(await sharp(made).metadata()).toMatchObject({ format: 'webp', width: 512, height: 512 });
    await expect(assistantReplyDeliveryActions({ ...base, source: source({ messageMedia }), delivery: { kind: 'make_sticker', messageId: 'video' } }))
      .rejects.toBeInstanceOf(AssistantReplyDeliveryError);
    // A message the assistant neither answers nor quotes comes from the archive only.
    await assistantReplyDeliveryActions({ ...base, mediaChatId: 'group@g.us', chatId: 'person@c.us', source: source({ messageMedia }),
      delivery: { kind: 'media', messageId: 'older', caption: 'The topo' } });
    expect(messageMedia).toHaveBeenLastCalledWith({ chatId: 'group@g.us', messageId: 'older', live: false });
  });

  it('shares media only from its own chat, and falls back to the transport only for the answered or quoted message', async () => {
    const photo = await jpeg();
    const archive = {
      findMessageByStanzaId: vi.fn(async ({ messageId }: { messageId: string }) => messageId === 'elsewhere' || messageId === 'here'
        ? { messageType: 'image', media: [{ id: messageId, hasBinary: true, retentionClass: 'standard', storedAt: new Date() }] } : null),
      getMediaDownload: vi.fn(async (id: string) => ({ chatId: id === 'here' ? 'group@g.us' : 'other@g.us', buffer: photo,
        media: { id, mimeType: 'image/jpeg', filename: 'topo.jpg', hasBinary: true, retentionClass: 'standard', storedAt: new Date() } }))
    };
    const downloadMedia = vi.fn(async () => ({ buffer: photo, mimeType: 'image/jpeg' }));
    const media = createAssistantReplyMediaSource({ transport: { downloadMedia }, archive });
    expect(await media.messageMedia({ chatId: 'group@g.us', messageId: 'here', live: false }))
      .toMatchObject({ kind: 'image', fileName: 'topo.jpg', mimeType: 'image/jpeg' });
    expect(await media.messageMedia({ chatId: 'group@g.us', messageId: 'elsewhere', live: false })).toBeUndefined();
    expect(downloadMedia).not.toHaveBeenCalled();
    expect(await media.messageMedia({ chatId: 'group@g.us', messageId: 'asked', live: true })).toMatchObject({ kind: 'image' });
    expect(downloadMedia).toHaveBeenCalledWith('asked');
    expect(media.favoriteStickers).toBeUndefined();
  });

  it('lists favourites with their emojis, reading each sticker once', async () => {
    const getFavoriteSticker = vi.fn(async (id: string) => ({ buffer: taggedWebp(id === FAVORITE ? ['😂'] : ['🧗']), mimeType: 'image/webp' }));
    const media = createAssistantReplyMediaSource({ transport: {
      downloadMedia: async () => null, getFavoriteSticker,
      listFavoriteStickers: async (offset = 0) => offset === 0
        ? { items: [{ id: FAVORITE }], hasMore: true, nextOffset: 1 } : { items: [{ id: OTHER }], hasMore: false, nextOffset: 2 }
    } });
    const expected = [{ id: FAVORITE, emojis: ['😂'], animated: false }, { id: OTHER, emojis: ['🧗'], animated: false }];
    expect(await media.favoriteStickers!()).toEqual(expected);
    expect(await media.favoriteStickers!()).toEqual(expected);
    expect(getFavoriteSticker).toHaveBeenCalledTimes(2);
  });

  it('sends a queued pass’s native message through the transport, a sticker as a sticker', async () => {
    const transport = { sendPoll: vi.fn(async () => ({})), sendMedia: vi.fn(async () => ({})), sendDocument: vi.fn(async () => ({})) };
    const file = { filename: 'sticker.webp', mimeType: 'image/webp', buffer: Buffer.from('x') };
    await sendAssistantReplyDelivery(transport as never, [
      { type: 'message.sendPoll', chatId: 'g@g.us', question: 'Q?', options: ['A', 'B'], allowMultipleAnswers: false },
      { type: 'message.sendSticker', chatId: 'g@g.us', file, idempotencyKey: 'k', requiredRemoteChatId: 'g@g.us' }
    ]);
    expect(transport.sendPoll).toHaveBeenCalledWith('g@g.us', 'Q?', ['A', 'B'], { allowMultipleAnswers: false });
    expect(transport.sendMedia).toHaveBeenCalledWith('g@g.us', file, { sticker: true, idempotencyKey: 'k', requiredRemoteChatId: 'g@g.us' });
    await expect(sendAssistantReplyDelivery(transport as never, [{ type: 'message.sendStickerPack', chatId: 'g@g.us',
      pack: { id: 'p', name: 'P', stickers: [{ file }] } }])).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('takes the native message from the model’s final turn, for the immediate reply only', async () => {
    const config = parseAssistantConfig({});
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ output_text: JSON.stringify({
      kind: 'final', text: 'Vote here.', question: null, options: null, reason: null, calls: null,
      deliveryJson: JSON.stringify({ kind: 'poll', question: 'Saturday?', options: ['Sintra', 'Cascais'] })
    }) })));
    const context = await buildAssistantContext({ scopeId: 'scope-1', actorWid: 'person@c.us', assistantConfig: config, permission: { allowed: true, reasons: [] } });
    const result = await runAssistant({ config, model: new OpenAiAssistantModel({ apiKey: 'test', fetchFn }), context, question: 'Where on Saturday?',
      tools: [], executeTool: async () => { throw new Error('Unexpected tool call'); } });
    expect(result).toMatchObject({ kind: 'final', text: 'Vote here.', delivery: { kind: 'poll', options: ['Sintra', 'Cascais'] } });
    expect(result.history[0]!.turn).not.toHaveProperty('delivery');
    const posted = JSON.parse(String(fetchFn.mock.calls[0]![1]?.body));
    expect(posted.text.format.schema.required).toContain('deliveryJson');
    expect(posted.input[0].content).toContain('Never send an event card yourself');
  });
});
