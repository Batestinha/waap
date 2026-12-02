import { describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import { readBaileysTrustedContactPrivacyToken } from '../../src/platform/transport/baileysTrustedContactToken';

describe('Baileys trusted-contact token lookup', () => {
  it('reads a current token from the authoritative LID key supplied by IAS evidence', async () => {
    const token = Buffer.from('trusted-contact-token');
    const get = vi.fn(async () => ({
      '100000000000001@lid': {
        token,
        timestamp: Math.floor(Date.now() / 1000)
      }
    }));

    await expect(readBaileysTrustedContactPrivacyToken({
      authState: { keys: { get } }
    } as never, participantEvidence({
      identityId: 'creator-id',
      phoneWid: '351900000001@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    }))).resolves.toEqual(Uint8Array.from(token));

    expect(get).toHaveBeenCalledWith('tctoken', [
      '100000000000001@lid'
    ]);
  });

  it('falls back to the authoritative IAS PN storage key when no LID is known', async () => {
    const token = Buffer.from('pn-trusted-contact-token');
    const get = vi.fn(async () => ({
      '351900000001@s.whatsapp.net': {
        token,
        timestamp: Math.floor(Date.now() / 1000)
      }
    }));
    const evidence = participantEvidence({
      identityId: 'creator-id',
      phoneWid: '351900000001@s.whatsapp.net'
    });

    await expect(readBaileysTrustedContactPrivacyToken({
      authState: { keys: { get } }
    } as never, evidence)).resolves.toEqual(Uint8Array.from(token));
    expect(get).toHaveBeenCalledWith('tctoken', ['351900000001@s.whatsapp.net']);
  });

  it('omits missing and expired tokens instead of emitting unauthoritative privacy bytes', async () => {
    const missingGet = vi.fn(async () => ({}));
    const evidence = participantEvidence({
      identityId: 'creator-id',
      phoneWid: '351900000001@s.whatsapp.net'
    });
    await expect(readBaileysTrustedContactPrivacyToken({
      authState: { keys: { get: missingGet } }
    } as never, evidence)).resolves.toBeUndefined();

    const expiredGet = vi.fn(async () => ({
      '351900000001@s.whatsapp.net': {
        token: Buffer.from('expired'),
        timestamp: 1
      }
    }));
    await expect(readBaileysTrustedContactPrivacyToken({
      authState: { keys: { get: expiredGet } }
    } as never, evidence)).resolves.toBeUndefined();
  });

  it('fails closed when the token store returns data outside the IAS-selected key', async () => {
    const evidence = participantEvidence({
      identityId: 'creator-id',
      phoneWid: '351900000001@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    });
    await expect(readBaileysTrustedContactPrivacyToken({
      authState: { keys: { get: async () => ({
        '10000000000029@lid': {
          token: Buffer.from('unrelated'),
          timestamp: Math.floor(Date.now() / 1000)
        }
      }) } },
    } as never, evidence)).rejects.toThrow(/outside the IAS-selected storage JID/i);
  });
});

function participantEvidence(input: {
  identityId: string;
  phoneWid: string;
  lidWid?: string | undefined;
}) {
  return buildGroupParticipantIdentityEvidence({
    identityId: input.identityId,
    canonicalWid: input.phoneWid.replace(/@s\.whatsapp\.net$/, '@c.us'),
    providerTargets: {
      baileys: input.phoneWid,
      whatsmeow: input.lidWid ?? input.phoneWid
    },
    correlationWids: input.lidWid
      ? [input.phoneWid, input.lidWid]
      : [input.phoneWid]
  });
}
