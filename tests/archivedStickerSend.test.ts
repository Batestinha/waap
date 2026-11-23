import { describe, expect, it } from 'vitest';
import { decideArchivedSticker, type ArchivedStickerHost, type ArchivedStickerPluginInput } from '../src/platform/chatArchive/archivedStickerSend';

const sha = 'a'.repeat(64);
const sticker = {
  messageType: 'sticker',
  waMsgId: 'false_group@g.us_STANZA_member@lid',
  media: [{ id: 'media-1', mimeType: 'image/webp', sha256: sha, hasBinary: true }]
};

function host(members: readonly string[], mode = 'ASSIST'): { host: ArchivedStickerHost; calls: ArchivedStickerPluginInput[] } {
  const calls: ArchivedStickerPluginInput[] = [];
  return {
    calls,
    host: {
      async coveredGroup(scopeId) {
        return { groupId: `group-${scopeId}`, groupWid: 'group@g.us', managementMode: mode };
      },
      async currentMembers() { return members; },
      async deliveryChatId(identityId) { return `${identityId}@lid`; },
      async plugin(input) { calls.push(input); return { result: input.intent === 'offer' ? 'offered' : 'sent' }; }
    }
  };
}

describe('archived sticker send', () => {
  it('does not ask the plugin when the viewer is not a current member', async () => {
    const { host: gateway, calls } = host(['member']);
    const decision = await decideArchivedSticker(gateway, {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['stranger'],
      scopeIds: ['scope'], now: new Date(), intent: 'offer'
    });
    expect(decision).toMatchObject({ result: 'refused', reason: 'not-a-member' });
    expect(calls).toEqual([]);
  });

  it('sends only to the member delivery chat the host resolves', async () => {
    const { host: gateway, calls } = host(['ada', 'bea']);
    const decision = await decideArchivedSticker(gateway, {
      message: sticker, archiveChatId: 'group@g.us', identityIds: ['bea', 'ada', 'stranger'],
      scopeIds: ['scope'], now: new Date(), intent: 'send'
    });
    expect(decision.result).toBe('sent');
    expect(calls.map((call) => call.intent)).toEqual(['offer', 'send']);
    expect(calls.every((call) => call.identityId === 'ada' && call.deliveryChatId === 'ada@lid')).toBe(true);
    expect(calls.every((call) => call.stanzaId === sticker.waMsgId && call.sha256 === sha)).toBe(true);
  });

  it('hides the action for an observe-only group and for a document that is not a sticker', async () => {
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
