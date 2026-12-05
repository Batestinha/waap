import { z } from 'zod';
import type {
  PluginWhatsAppAdministration, WhatsAppAdministrationOperation
} from '../../../packages/plugin-sdk/src/whatsapp-administration';
import type { GroupManager } from '../governance/groups/groupManager';
import type { CommunityGroupSuggestion, TransportAdapter } from '../transport/transportTypes';

type GroupOperation =
  | { kind: 'advanced-chat-privacy'; enabled: boolean }
  | { kind: 'reports' | 'past-members' }
  | { kind: 'report'; messageId: string };

type GroupAdministrationDependencies = {
  transport: TransportAdapter;
  groups: Pick<GroupManager, 'syncGroupCommunityMetadata'>;
  hasArchivedMessage(chatId: string, messageId: string): Promise<boolean>;
};

const groupWidSchema = z.string().regex(/^[^\s@:]+@g\.us$/u);
const creatorWidSchema = z.string().regex(/^[^\s@:]+@(?:lid|s\.whatsapp\.net)$/u);
const socketRead = { requiredProviderId: 'whatsmeow' } as const;

function operationError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

export async function operateGroupAdministration(
  deps: Pick<GroupAdministrationDependencies, 'transport' | 'hasArchivedMessage'>,
  groupWid: string,
  operation: GroupOperation,
  signal?: AbortSignal
): Promise<unknown> {
  if (!deps.transport.operateNativeGroupSettings) throw operationError(501, 'This WhatsApp group operation is unavailable.');
  if (operation.kind === 'report') {
    const messageId = operation.messageId;
    if (!messageId.trim() || messageId.length > 160 || !await deps.hasArchivedMessage(groupWid, messageId)) {
      throw operationError(400, 'Select an archived message from this conversation.');
    }
  }
  signal?.throwIfAborted();
  return deps.transport.operateNativeGroupSettings(groupWid, operation);
}

export async function attachExistingCommunityGroup(
  deps: Pick<GroupAdministrationDependencies, 'transport' | 'groups'>,
  communityWid: string,
  childGroupWid: string,
  hidden: boolean,
  signal?: AbortSignal
) {
  const child = await deps.transport.getGroupMetadataSnapshot(childGroupWid, { ...socketRead, signal });
  if (child.chatId !== childGroupWid || childGroupWid === communityWid || child.source === 'not-found' ||
      child.isCommunity || child.isCommunityAnnounce || (child.linkedParent && child.linkedParent !== communityWid)) {
    throw operationError(409, 'Choose a standalone WhatsApp group.');
  }
  const role = await deps.transport.getGroupCapabilities(childGroupWid, { ...socketRead, signal });
  if (!role.botIsAdmin) throw operationError(409, 'The account must be an admin of the group to attach it.');
  signal?.throwIfAborted();
  if (!child.linkedParent) {
    await deps.transport.linkCommunityGroup(childGroupWid, communityWid, [], [], { hidden });
  }
  // WhatsApp may accept the link before the changed topology becomes visible. A
  // metadata failure after the write must not suggest that the link was rolled back.
  const metadata = await deps.groups.syncGroupCommunityMetadata(childGroupWid, deps.transport).catch(() => null);
  // GetGroupInfo represents a visible subgroup by omitting the hidden_group node.
  const confirmed = metadata?.linkedParentChatId === communityWid && (metadata.isHidden === hidden ||
    (!hidden && metadata.isHidden === undefined && metadata.metadataSource === 'whatsmeow.GetGroupInfo'));
  return { metadata, status: confirmed ? 'succeeded' as const : 'partial' as const };
}

export async function decideCommunityGroupSuggestion(
  deps: Pick<GroupAdministrationDependencies, 'transport' | 'groups'>,
  suggestion: CommunityGroupSuggestion,
  hintGroupWid: string,
  decision: 'approve' | 'reject',
  signal?: AbortSignal
) {
  const { communityJid, childGroupJid, creatorJid } = suggestion;
  signal?.throwIfAborted();
  if (decision === 'reject') {
    return deps.transport.rejectCommunityGroupSuggestion(suggestion, hintGroupWid);
  }
  if (!deps.transport.operateCommunitySuggestions) throw operationError(501, 'Subgroup suggestion approval is unavailable.');
  const result = await deps.transport.operateCommunitySuggestions(
    communityJid, hintGroupWid, { kind: 'approve', childGroupJid, creatorJid }
  );
  const metadata = await deps.groups.syncGroupCommunityMetadata(childGroupJid, deps.transport).catch(() => null);
  const providerResult = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  return { ...providerResult, linked: metadata?.linkedParentChatId === communityJid };
}

const reportQueueSchema = z.object({ messageIds: z.array(z.string()).nullable() });
const departureHistorySchema = z.object({
  windowDays: z.number().int().positive(),
  items: z.array(z.object({ wid: z.string(), at: z.string().datetime({ offset: true }), reason: z.string() }))
});

export function pluginWhatsAppAdministration(deps: GroupAdministrationDependencies & {
  authorize(input: Parameters<PluginWhatsAppAdministration>[0], targetGroupWid: string): Promise<boolean>;
  canAttachChild(scopeId: string, actorIdentityId: string, childGroupWid: string): Promise<boolean>;
}): PluginWhatsAppAdministration {
  return async (input) => {
    const groupWid = groupWidSchema.parse(input.groupWid);
    const { operation, signal } = input;
    if (!await deps.authorize(input, groupWid)) throw operationError(403, 'Shared Settings access is required.');
    const metadata = await deps.transport.getGroupMetadataSnapshot(groupWid, { ...socketRead, signal });
    if (metadata.chatId !== groupWid || metadata.source === 'not-found') throw operationError(404, 'WhatsApp group not found.');
    switch (operation.kind) {
      case 'attach-group':
      case 'subgroup-suggestions':
      case 'decide-subgroup-suggestion': {
        const reviewing = operation.kind !== 'attach-group';
        const communityWid = metadata.isCommunity ? groupWid : metadata.linkedParent;
        if (!communityWid || !groupWidSchema.safeParse(communityWid).success) throw operationError(400, 'Select a community or one of its joined groups.');
        if (reviewing && metadata.isCommunity) throw operationError(400, 'Select a joined community subgroup.');
        if (communityWid !== groupWid && !await deps.authorize(input, communityWid)) {
          throw operationError(403, 'Shared Settings must cover the community as well as the selected subgroup.');
        }
        const [parent, role] = await Promise.all([
          communityWid === groupWid ? metadata : deps.transport.getGroupMetadataSnapshot(communityWid, { ...socketRead, signal }),
          deps.transport.getGroupCapabilities(communityWid, { ...socketRead, signal })
        ]);
        if (parent.chatId !== communityWid || !parent.isCommunity || !role.botIsAdmin) {
          throw operationError(403, 'The account must be an admin of the selected community.');
        }
        if (operation.kind === 'attach-group') {
          const parsed = groupWidSchema.safeParse(operation.childGroupWid);
          if (!parsed.success) throw operationError(400, 'Enter a WhatsApp group ID.');
          const child = parsed.data;
          if (!await deps.canAttachChild(input.scopeId, input.actorIdentityId, child)) {
            throw operationError(403, 'The existing group is outside these Shared Settings.');
          }
          const attached = await attachExistingCommunityGroup(deps, communityWid, child, operation.visibility === 'hidden', signal);
          return { kind: attached.status === 'succeeded' ? 'completed' : 'unconfirmed' };
        }
        const hintRole = await deps.transport.getGroupCapabilities(groupWid, { ...socketRead, signal });
        if (!hintRole.botIsMember) throw operationError(403, 'Select a joined community subgroup.');
        signal?.throwIfAborted();
        const suggestions = (await deps.transport.listCommunityGroupSuggestions(communityWid, groupWid))
          .filter((suggestion) => suggestion.communityJid === communityWid);
        if (operation.kind === 'subgroup-suggestions') return { kind: 'subgroup-suggestions', items: suggestions };
        const child = groupWidSchema.safeParse(operation.childGroupWid);
        const creator = creatorWidSchema.safeParse(operation.creatorWid);
        if (!child.success || !creator.success) throw operationError(400, 'Enter the group and creator IDs from the suggestion.');
        const match = suggestions.find((suggestion) => suggestion.childGroupJid === child.data && suggestion.creatorJid === creator.data);
        if (!match) return { kind: 'already-absent' };
        const result = await decideCommunityGroupSuggestion(deps, match, groupWid, operation.decision, signal);
        if ('linked' in result) return { kind: result.linked ? 'completed' : 'unconfirmed' };
        return { kind: result.status === 'already-absent' ? 'already-absent' : 'completed' };
      }
      default:
        return runGroupOperation(deps, groupWid, operation, Boolean(metadata.isCommunity), signal);
    }
  };
}

async function runGroupOperation(
  deps: GroupAdministrationDependencies,
  groupWid: string,
  operation: Extract<WhatsAppAdministrationOperation, { kind: GroupOperation['kind'] }>,
  isCommunity: boolean,
  signal?: AbortSignal
) {
  const role = await deps.transport.getGroupCapabilities(groupWid, { ...socketRead, signal });
  if (isCommunity || !role.botIsMember || ((operation.kind === 'reports' || operation.kind === 'advanced-chat-privacy') && !role.botIsAdmin)) {
    throw operationError(403, 'The WhatsApp account does not have the required group role.');
  }
  signal?.throwIfAborted();
  const result = await operateGroupAdministration(deps, groupWid, operation, signal);
  if (operation.kind === 'reports') {
    return { kind: 'reports' as const, messageIds: reportQueueSchema.parse(result).messageIds ?? [] };
  }
  if (operation.kind === 'past-members') {
    return { kind: 'past-members' as const, ...departureHistorySchema.parse(result) };
  }
  return { kind: 'completed' as const };
}
