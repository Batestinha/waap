import { z } from 'zod';
import type { CommunitySubgroupLinkProbe, TransportAdapter } from '../../platform/transport/transportTypes';

const groupJidSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

export const communitySubgroupLinkProbeActionSchema = z.object({
  childGroupJid: groupJidSchema,
  parentCommunityJid: groupJidSchema,
  expectedParticipantWids: z.array(z.string().trim().min(1)).max(2_000).default([])
}).strict();

export async function executeCommunitySubgroupLinkProbeAction(
  transport: TransportAdapter,
  body: unknown
): Promise<CommunitySubgroupLinkProbe> {
  const input = communitySubgroupLinkProbeActionSchema.parse(body);
  return transport.probeCommunitySubgroupLink(
    input.childGroupJid,
    input.parentCommunityJid,
    input.expectedParticipantWids
  );
}
