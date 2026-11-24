import { describe, expect, it } from 'vitest';
import { clearArchivedStickerOfferCache, decideArchivedSticker, type ArchivedStickerHost, type ArchivedStickerPackPluginInput, type ArchivedStickerPluginInput } from '../src/platform/chatArchive/archivedStickerSend';

const sha = 'a'.repeat(64);
const sticker = {
  messageType: 'sticker',
  waMsgId: 'false_group@g.us_STANZA_member@lid',
  media: [{ id: 'media-1', mimeType: 'image/webp', sha256: sha, hasBinary: true }]
};

function host(members: readonly string[], mode = 'ASSIST'): {
  host: ArchivedStickerHost; calls: ArchivedStickerPluginInput[]; packs: ArchivedStickerPackPluginInput[];
} {
  const calls: ArchivedStickerPluginInput[] = [];
  const packs: ArchivedStickerPackPluginInput[] = [];
  return {
    calls, packs,
    host: {
      async coveredGroup(scopeId) {
        return { groupId: `group-${scopeId}`, groupWid: 'group@g.us', managementMode: mode };
      },
      async currentMembers() { return members; },
      async deliveryChatId(identityId) { return `${identityId}@lid`; },
      async plugin(input) { calls.push(input); return { result: input.intent === 'offer' ? 'offered' : 'sent' }; },
      async pluginPack(input) { packs.push(input); return { result: input.intent === 'offer' ? 'offered' : 'sent' }; }
    }
  };
}

const packSha = 'b'.repeat(64);
const pack = {
  messageType: 'sticker_pack',
  waMsgId: 'false_group@g.us_PACK_member@lid',
  payloadJson: { version: 1, kind: 'sticker_pack', stickerPack: { name: 'Linha', stickers: [{ fileName: 'one.webp' }, { fileName: 'two.webp', lottie: true }] } },
  media: [
    { id: 'pack-1', filename: 'one.webp', mimeType: 'image/webp', sha256: packSha, hasBinary: true },
    { id: 'thumb', filename: 'thumb.jpg', mimeType: 'image/jpeg', sha256: 'c'.repeat(64), hasBinary: true }
  ]
};

describe('archived sticker send', () => {
  it('does not ask the plugin when the viewer is not a current member', async () => {
    clearArchivedStickerOfferCache();
    const { host: gateway, calls } = host(['member']);
    const decision = await decideArchivedSticker(gateway, {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['stranger'],
      scopeIds: ['scope'], now: new Date(), intent: 'offer'
    });
    expect(decision).toMatchObject({ result: 'refused', reason: 'not-a-member' });
    expect(calls).toEqual([]);
  });

  it('sends only to the member delivery chat the host resolves', async () => {
    clearArchivedStickerOfferCache();
    const { host: gateway, calls } = host(['ada', 'bea']);
    const decision = await decideArchivedSticker(gateway, {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['bea', 'ada', 'stranger'],
      scopeIds: ['scope'], now: new Date(), intent: 'send'
    });
    expect(decision.result).toBe('sent');
    expect(decision.action).toBe('send-sticker');
    expect(calls.map((call) => call.intent)).toEqual(['send']);
    expect(calls.every((call) => call.identityId === 'ada' && call.deliveryChatId === 'ada@lid')).toBe(true);
    expect(calls.every((call) => call.stanzaId === sticker.waMsgId && call.sha256 === sha)).toBe(true);
  });

  it('reuses a recent offer without asking the plugin again', async () => {
    clearArchivedStickerOfferCache();
    const { host: gateway, calls } = host(['ada']);
    const input = {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['ada'],
      scopeIds: ['scope'], now: new Date(), intent: 'offer' as const
    };
    expect((await decideArchivedSticker(gateway, input)).result).toBe('offered');
    expect((await decideArchivedSticker(gateway, input)).action).toBe('send-sticker');
    expect(calls).toHaveLength(1);
  });

  it('offers a pack only when its WebP stickers are still retained', async () => {
    clearArchivedStickerOfferCache();
    const { host: gateway, calls, packs } = host(['ada']);
    const decision = await decideArchivedSticker(gateway, {
      message: pack, archiveChatId: 'group@g.us', identityIds: ['ada'],
      scopeIds: ['scope'], now: new Date(), intent: 'offer'
    });
    expect(decision).toMatchObject({ result: 'offered', action: 'send-sticker-pack' });
    expect(calls).toEqual([]);
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ name: 'Linha', stickers: [{ mediaId: 'pack-1', sha256: packSha }], intent: 'offer' });
    const empty = await decideArchivedSticker(gateway, {
      message: { messageType: 'sticker_pack', waMsgId: 'PACK', payloadJson: null, media: [] },
      archiveChatId: 'group@g.us', identityIds: ['ada'], scopeIds: ['scope'], now: new Date(), intent: 'offer'
    });
    expect(empty).toMatchObject({ result: 'refused', reason: 'not-a-pack' });
    expect(packs).toHaveLength(1);
  });

  it('hides the action for an observe-only group and for a document that is not a sticker', async () => {
    clearArchivedStickerOfferCache();
    const observe = host(['ada'], 'OBSERVE');
    expect((await decideArchivedSticker(observe.host, {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['ada'],
      scopeIds: ['scope'], now: new Date(), intent: 'offer'
    })).reason).toBe('observe-only');
    expect(observe.calls).toEqual([]);
    const { host: gateway, calls } = host(['ada']);
    expect((await decideArchivedSticker(gateway, {
      message: { ...sticker, messageType: 'document' }, archiveChatId: 'group@g.us', identityIds: ['ada'],
      scopeIds: ['scope'], now: new Date(), intent: 'send'
    })).reason).toBe('not-a-sticker');
    expect(calls).toEqual([]);
  });
});
