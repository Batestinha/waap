import { z } from 'zod';
import type {
  CommunitySubgroupLinkRearmResult,
  TransportAdapter
} from '../../platform/transport/transportTypes';

const groupJidSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

export const communitySubgroupLinkRearmActionSchema = z.object({
  childGroupJid: groupJidSchema,
  parentCommunityJid: groupJidSchema
}).strict();

export async function executeCommunitySubgroupLinkRearmAction(
  transport: TransportAdapter,
  body: unknown
): Promise<CommunitySubgroupLinkRearmResult> {
  const input = communitySubgroupLinkRearmActionSchema.parse(body);
  return transport.rearmNeverAttemptedCommunitySubgroupLink(
    input.childGroupJid,
    input.parentCommunityJid
  );
}
