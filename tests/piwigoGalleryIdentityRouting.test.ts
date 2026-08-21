import { describe, expect, it, vi } from 'vitest';
import { resolveGalleryUploadWhatsappJid } from '../src/plugins/official/piwigo-gallery/identityRouting';
import { identityAddressResolution } from './identityAddressTestDouble';

const ACTOR_IDENTITY_ID = 'identity-actor';
const ACTOR_LID = '118000720031768@lid';
const ACTOR_PHONE_WID = '351900000001@c.us';

describe('Piwigo gallery authoritative identity routing', () => {
  it('projects the actor upload address from actorIdentityId and never from a stored actor WID', async () => {
    const actor = identityAddressResolution(
      ACTOR_LID,
      [ACTOR_LID, ACTOR_PHONE_WID],
      ACTOR_LID,
      undefined,
      ACTOR_IDENTITY_ID
    );
    const resolveStableIdentityById = vi.fn(async () => actor);
    const resolveIdentityAddress = vi.fn();

    await expect(resolveGalleryUploadWhatsappJid({
      resolveStableIdentityById,
      resolveIdentityAddress
    }, {
      actorIdentityId: ACTOR_IDENTITY_ID
    })).resolves.toBe(ACTOR_PHONE_WID);

    expect(resolveStableIdentityById).toHaveBeenCalledWith(ACTOR_IDENTITY_ID);
    expect(resolveIdentityAddress).not.toHaveBeenCalled();
  });

  it('uses an independently resolved Piwigo link only when it belongs to the actor identity', async () => {
    const actor = identityAddressResolution(
      ACTOR_LID,
      [ACTOR_LID, ACTOR_PHONE_WID],
      ACTOR_LID,
      undefined,
      ACTOR_IDENTITY_ID
    );
    const linked = identityAddressResolution(
      '351900000001@s.whatsapp.net',
      [ACTOR_LID, ACTOR_PHONE_WID],
      ACTOR_LID,
      undefined,
      ACTOR_IDENTITY_ID
    );
    const resolveIdentityAddress = vi.fn(async () => linked);

    await expect(resolveGalleryUploadWhatsappJid({
      resolveStableIdentityById: vi.fn(async () => actor),
      resolveIdentityAddress
    }, {
      actorIdentityId: ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351900000001@s.whatsapp.net'
    })).resolves.toBe(ACTOR_PHONE_WID);

    expect(resolveIdentityAddress).toHaveBeenCalledWith('351900000001@s.whatsapp.net');
  });

  it('fails closed when the persisted Piwigo link belongs to another identity', async () => {
    const actor = identityAddressResolution(
      ACTOR_LID,
      [ACTOR_LID, ACTOR_PHONE_WID],
      ACTOR_LID,
      undefined,
      ACTOR_IDENTITY_ID
    );
    const other = identityAddressResolution(
      '351900000002@c.us',
      ['351900000002@c.us'],
      '351900000002@c.us',
      undefined,
      'identity-other'
    );

    await expect(resolveGalleryUploadWhatsappJid({
      resolveStableIdentityById: vi.fn(async () => actor),
      resolveIdentityAddress: vi.fn(async () => other)
    }, {
      actorIdentityId: ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351900000002@c.us'
    })).rejects.toThrow('Piwigo-linked WhatsApp address belongs to identity-other');
  });
});
