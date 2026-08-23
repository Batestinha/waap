import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { PluginParticipantIdentity } from '../types';

export type StableParticipantIdentityResolver = (
  wid: string
) => Promise<StableIdentityAddressResolution>;

export function pluginParticipantIdentity(
  resolution: StableIdentityAddressResolution
): PluginParticipantIdentity {
  return {
    identityId: resolution.identityId,
    ...(resolution.displayName?.trim() ? { displayName: resolution.displayName.trim() } : {}),
    sourceWid: resolution.originalWid,
    deliveryChatId: resolution.deliveryChatId,
    canonicalWid: resolution.canonicalWid,
    mentionWid: resolution.mentionWid,
    addressBookWid: resolution.addressBookWid
  };
}

export async function resolvePluginParticipantIdentities(
  wids: readonly string[],
  resolve: StableParticipantIdentityResolver
): Promise<PluginParticipantIdentity[]> {
  const cleanWids = [...new Set(wids.map((wid) => wid.trim()).filter(Boolean))];
  const resolved = await Promise.all(cleanWids.map(async (wid) =>
    pluginParticipantIdentity(await resolve(wid))
  ));
  const byIdentityId = new Map<string, PluginParticipantIdentity>();
  for (const identity of resolved) {
    if (!byIdentityId.has(identity.identityId)) {
      byIdentityId.set(identity.identityId, identity);
    }
  }
  return [...byIdentityId.values()];
}
