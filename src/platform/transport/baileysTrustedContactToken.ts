import type { WASocket } from '@whiskeysockets/baileys';
import { isTcTokenExpired } from '@whiskeysockets/baileys/lib/Utils/tc-token-utils.js';
import {
  groupParticipantIdentityEvidenceSchema,
  type GroupParticipantIdentityEvidence
} from '../identity/groupParticipantIdentityEvidence';

type BaileysTrustedContactTokenSocket = Pick<WASocket, 'authState'>;

/**
 * Reads the exact trusted-contact token owned by the active Baileys auth state.
 * Group-create consumes the token bytes inside a `<privacy>` participant child;
 * it must not rederive identity or borrow another provider's token store.
 */
export async function readBaileysTrustedContactPrivacyToken(
  socket: BaileysTrustedContactTokenSocket,
  participantEvidenceInput: GroupParticipantIdentityEvidence
): Promise<Uint8Array | undefined> {
  const participantEvidence = groupParticipantIdentityEvidenceSchema.parse(participantEvidenceInput);
  // IAS selects the same current storage address WA Web would resolve: the
  // current LID when known, otherwise the authoritative PN. Do not inspect
  // historical alias buckets or choose between tokens downstream.
  const storageJid = participantEvidence.providerTargets.whatsmeow;
  if (!participantEvidence.correlationWids.includes(storageJid)) {
    throw new Error(
      `IAS trusted-contact storage JID ${storageJid} is outside identity evidence ` +
      `${participantEvidence.identityId}.`
    );
  }
  const stored = await socket.authState.keys.get('tctoken', [storageJid]);
  const unexpectedStoredJids = Object.keys(stored).filter((jid) => jid !== storageJid);
  if (unexpectedStoredJids.length > 0) {
    throw new Error(
      `Baileys trusted-contact token lookup returned keys outside the IAS-selected storage JID: ` +
      `${unexpectedStoredJids.join(', ')}.`
    );
  }
  const entry = stored[storageJid];
  if (
    !entry?.token?.length
    || entry.timestamp === undefined
    || isTcTokenExpired(entry.timestamp)
  ) {
    return undefined;
  }
  return Uint8Array.from(entry.token);
}
