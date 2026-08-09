import type { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { isTransportCommunitySubgroupCandidateCreationError } from '../../platform/transport/transportErrors';
import type { CreatedGroup, TransportAdapter } from '../../platform/transport/transportTypes';

export async function provisionRuntimeCommunitySubgroup(input: {
  transport: TransportAdapter;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  title: string;
  participantReferences: string[];
  parentCommunityWid: string;
  checkpointStandalone(candidate: CreatedGroup): Promise<void>;
}): Promise<CreatedGroup> {
  let candidate: Awaited<ReturnType<TransportAdapter['createCommunitySubgroupCandidate']>>;
  try {
    candidate = await input.transport.createCommunitySubgroupCandidate(
      input.title,
      input.parentCommunityWid
    );
  } catch (error) {
    if (isTransportCommunitySubgroupCandidateCreationError(error)) {
      await input.checkpointStandalone(error.created);
    }
    throw error;
  }

  await input.checkpointStandalone(candidate);
  await input.transport.linkCommunityGroup(candidate.chatId, input.parentCommunityWid, [], []);

  const participants = { ...candidate.participants };
  const reconciledIdentityIds = new Set<string>();
  for (const participantReference of uniqueNonEmptyStrings(input.participantReferences)) {
    let participantWid: string;
    try {
      const identity = await input.identityAddresses.resolveStableIdentity(participantReference);
      if (reconciledIdentityIds.has(identity.identityId)) {
        participants[participantReference] = {
          message: `Identity ${identity.identityId} was already reconciled.`,
          isGroupCreator: false,
          isInviteV4Sent: false
        };
        continue;
      }
      reconciledIdentityIds.add(identity.identityId);
      participantWid = identity.deliveryChatId;
    } catch (error) {
      participants[participantReference] = failedParticipantResult(
        `Authoritative identity resolution failed: ${errorMessage(error)}`
      );
      continue;
    }

    try {
      const result = await input.transport.addParticipant(candidate.chatId, participantWid);
      participants[participantReference] = {
        ...(result?.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
        ...(result?.message ? { message: result.message } : {}),
        isGroupCreator: false,
        isInviteV4Sent: result?.isInviteV4Sent ?? false
      };
    } catch (error) {
      participants[participantReference] = failedParticipantResult(
        `Participant add/invite failed: ${errorMessage(error)}`
      );
    }
  }

  return {
    chatId: candidate.chatId,
    title: candidate.title,
    participants
  };
}

function failedParticipantResult(message: string) {
  return {
    message,
    isGroupCreator: false,
    isInviteV4Sent: false
  };
}

function uniqueNonEmptyStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
