import { z } from 'zod';
import type { IdentityAddressService } from '../../platform/identity/identityAddressService';
import type { CommunitySubgroupLinkProbe, TransportAdapter } from '../../platform/transport/transportTypes';

const groupJidSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

export const communitySubgroupLinkProbeActionSchema = z.object({
  childGroupJid: groupJidSchema,
  parentCommunityJid: groupJidSchema,
  expectedParticipantIdentityIds: z.array(z.string().trim().min(1)).max(2_000).default([])
}).strict();

export async function executeCommunitySubgroupLinkProbeAction(
  transport: TransportAdapter,
  identityAddresses: Pick<IdentityAddressService, 'resolveGroupParticipantEvidenceByIdentityId'>,
  body: unknown
): Promise<CommunitySubgroupLinkProbe> {
  const input = communitySubgroupLinkProbeActionSchema.parse(body);
  const expectedParticipantEvidence = await Promise.all(
    input.expectedParticipantIdentityIds.map((identityId) =>
      identityAddresses.resolveGroupParticipantEvidenceByIdentityId(identityId))
  );
  return transport.probeCommunitySubgroupLink(
    input.childGroupJid,
    input.parentCommunityJid,
    expectedParticipantEvidence
  );
}
