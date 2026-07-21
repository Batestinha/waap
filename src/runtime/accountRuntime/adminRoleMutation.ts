import type { GroupParticipant, TransportAdapter } from '../../platform/transport/transportTypes';

export type AdminRoleOperation = 'promote' | 'demote';
export type AdminRoleMutationStatus = 'succeeded' | 'partial' | 'failed';

export interface AdminRoleParticipantMutationResult {
  participantWid: string;
  operation: AdminRoleOperation;
  status: 'succeeded' | 'failed';
  desiredAdmin: boolean;
  attempts: number;
  displayName?: string | undefined;
  currentAdmin?: boolean | undefined;
  message?: string | undefined;
}

export interface VerifiedAdminRoleMutationResult {
  chatId: string;
  controlId: string;
  operation: AdminRoleOperation;
  participantWids: string[];
  status: AdminRoleMutationStatus;
  succeededCount: number;
  failedCount: number;
  results: AdminRoleParticipantMutationResult[];
}

export interface ExecuteVerifiedAdminRoleMutationInput {
  transport: Pick<TransportAdapter, 'promoteParticipant' | 'demoteParticipant' | 'getGroupParticipants'>;
  chatId: string;
  controlId: string;
  participantWids: string[];
  operation: AdminRoleOperation;
  verifyAttempts?: number | undefined;
  verifyDelayMs?: number | undefined;
}

const DEFAULT_VERIFY_ATTEMPTS = 8;
const DEFAULT_VERIFY_DELAY_MS = 500;

export async function executeVerifiedAdminRoleMutation(
  input: ExecuteVerifiedAdminRoleMutationInput
): Promise<VerifiedAdminRoleMutationResult> {
  const participantWids = uniqueNonEmptyStrings(input.participantWids);
  const results: AdminRoleParticipantMutationResult[] = [];
  const verifyAttempts = positiveInteger(input.verifyAttempts, DEFAULT_VERIFY_ATTEMPTS);
  const verifyDelayMs = Math.max(0, Math.floor(input.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS));

  for (const participantWid of participantWids) {
    const desiredAdmin = input.operation === 'promote';
    try {
      if (input.operation === 'promote') {
        await input.transport.promoteParticipant(input.chatId, participantWid);
      } else {
        await input.transport.demoteParticipant(input.chatId, participantWid);
      }
    } catch (error) {
      results.push({
        participantWid,
        operation: input.operation,
        status: 'failed',
        desiredAdmin,
        attempts: 0,
        message: `${capitalizedOperationLabel(input.operation)} request failed: ${errorMessage(error)}`
      });
      continue;
    }

    results.push(await verifyParticipantAdminRole({
      transport: input.transport,
      chatId: input.chatId,
      participantWid,
      operation: input.operation,
      desiredAdmin,
      verifyAttempts,
      verifyDelayMs
    }));
  }

  const failedCount = results.filter((result) => result.status === 'failed').length;
  const succeededCount = results.length - failedCount;
  return {
    chatId: input.chatId,
    controlId: input.controlId,
    operation: input.operation,
    participantWids,
    status: failedCount === 0 ? 'succeeded' : succeededCount > 0 ? 'partial' : 'failed',
    succeededCount,
    failedCount,
    results
  };
}

async function verifyParticipantAdminRole(input: {
  transport: Pick<TransportAdapter, 'getGroupParticipants'>;
  chatId: string;
  participantWid: string;
  operation: AdminRoleOperation;
  desiredAdmin: boolean;
  verifyAttempts: number;
  verifyDelayMs: number;
}): Promise<AdminRoleParticipantMutationResult> {
  let lastParticipant: GroupParticipant | undefined;
  let lastError: unknown;

  for (let attempt = 1; attempt <= input.verifyAttempts; attempt += 1) {
    try {
      const participants = await input.transport.getGroupParticipants(input.chatId);
      lastParticipant = participants.find((participant) => participant.wid === input.participantWid);
      if (lastParticipant && isGroupAdmin(lastParticipant) === input.desiredAdmin) {
        return participantResult(input, 'succeeded', attempt, lastParticipant);
      }
    } catch (error) {
      lastError = error;
    }

    if (attempt < input.verifyAttempts && input.verifyDelayMs > 0) {
      await delay(input.verifyDelayMs);
    }
  }

  return participantResult(
    input,
    'failed',
    input.verifyAttempts,
    lastParticipant,
    verificationFailureMessage(input.operation, input.desiredAdmin, lastParticipant, lastError)
  );
}

function participantResult(
  input: {
    participantWid: string;
    operation: AdminRoleOperation;
    desiredAdmin: boolean;
  },
  status: 'succeeded' | 'failed',
  attempts: number,
  participant?: GroupParticipant | undefined,
  message?: string | undefined
): AdminRoleParticipantMutationResult {
  return {
    participantWid: input.participantWid,
    operation: input.operation,
    status,
    desiredAdmin: input.desiredAdmin,
    attempts,
    ...(participant?.displayName ? { displayName: participant.displayName } : {}),
    ...(participant ? { currentAdmin: isGroupAdmin(participant) } : {}),
    ...(message ? { message } : {})
  };
}

function verificationFailureMessage(
  operation: AdminRoleOperation,
  desiredAdmin: boolean,
  participant: GroupParticipant | undefined,
  error: unknown
): string {
  if (error) {
    return `Could not verify admin role after ${operationLabel(operation)}: ${errorMessage(error)}`;
  }
  if (!participant) {
    return `Participant was not found after ${operationLabel(operation)}.`;
  }
  return desiredAdmin
    ? 'Participant is still not a group admin after promote.'
    : 'Participant is still a group admin after demote.';
}

function isGroupAdmin(participant: GroupParticipant): boolean {
  return participant.isAdmin || participant.isSuperAdmin;
}

function operationLabel(operation: AdminRoleOperation): string {
  return operation === 'promote' ? 'promote' : 'demote';
}

function capitalizedOperationLabel(operation: AdminRoleOperation): string {
  return operation === 'promote' ? 'Promote' : 'Demote';
}

function uniqueNonEmptyStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  const parsed = Math.floor(value ?? fallback);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
