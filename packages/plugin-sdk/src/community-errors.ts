import type { ManagedCommunitySubgroup } from './transport';
import { markPortableError, hasPortableErrorKind } from './error-identity';
import { communityLinkPreconditionReason, communityLinkMutationDisposition, communityLinkRecoveryDisposition,
  type TransportCommunityLinkMutationDisposition, type TransportCommunityLinkPreconditionReason,
  type TransportCommunityLinkRecoveryDisposition, type TransportCommunitySubgroupPreCreateCertainty,
  type TransportCommunitySubgroupPreCreateDetails } from './transport-errors';
export type ManagedCommunitySubgroupProvisioningStage =
  | 'create_candidate'
  | 'register_standalone'
  | 'reconcile_creator'
  | 'reconcile_attendees'
  | 'link_parent'
  | 'register_linked_child'
  | 'reconcile_settings'
  | 'reconcile_parent_policy';

export interface ManagedCommunitySubgroupProvisioningContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  parentCommunityWid: string;
  created: ManagedCommunitySubgroup;
  standaloneRegistered: boolean;
  attendeesReconciled: boolean;
  communityLinkConfirmed: boolean;
  linkedChildRegistered: boolean;
}

export interface ManagedCommunitySubgroupPreCreateContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  parentCommunityWid: string;
  title: string;
  creatorIdentityId: string;
  providerId: string;
  certainty: TransportCommunitySubgroupPreCreateCertainty;
  details: TransportCommunitySubgroupPreCreateDetails;
}

export class ManagedCommunitySubgroupProvisioningError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'ManagedCommunitySubgroupProvisioningError'); }
  readonly code = 'managed_community_subgroup_provisioning_failed';
  readonly recoveryDisposition: TransportCommunityLinkRecoveryDisposition | undefined;
  readonly mutationDisposition: TransportCommunityLinkMutationDisposition | undefined;
  readonly preconditionReason: TransportCommunityLinkPreconditionReason | undefined;

  constructor(
    readonly stage: ManagedCommunitySubgroupProvisioningStage,
    readonly provisioning: ManagedCommunitySubgroupProvisioningContext,
    cause: unknown
  ) {
    super(
      `Managed community subgroup failed while ${managedCommunitySubgroupProvisioningStageLabel(stage)}: ${errorMessage(cause)}`,
      { cause }
    );
    markPortableError(this, 'ManagedCommunitySubgroupProvisioningError');
    this.name = 'ManagedCommunitySubgroupProvisioningError';
    this.recoveryDisposition = communityLinkRecoveryDisposition(cause);
    this.mutationDisposition = communityLinkMutationDisposition(cause);
    this.preconditionReason = communityLinkPreconditionReason(cause);
  }

  get created(): ManagedCommunitySubgroup {
    return this.provisioning.created;
  }
}

export class ManagedCommunitySubgroupPreCreateError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasPortableErrorKind(value, 'ManagedCommunitySubgroupPreCreateError'); }
  readonly code = 'managed_community_subgroup_pre_create_failed';
  readonly stage = 'create_standalone' as const;

  constructor(
    readonly provisioning: ManagedCommunitySubgroupPreCreateContext,
    cause: unknown
  ) {
    super(
      `Managed community subgroup failed before returning a community subgroup: ${errorMessage(cause)}`,
      { cause }
    );
    markPortableError(this, 'ManagedCommunitySubgroupPreCreateError');
    this.name = 'ManagedCommunitySubgroupPreCreateError';
  }

  get retryableWithoutCheckpoint(): boolean {
    return this.provisioning.certainty === 'not_created';
  }
}

export function isManagedCommunitySubgroupProvisioningError(
  error: unknown
): error is ManagedCommunitySubgroupProvisioningError {
  return error instanceof ManagedCommunitySubgroupProvisioningError;
}

export function isManagedCommunitySubgroupPreCreateError(
  error: unknown
): error is ManagedCommunitySubgroupPreCreateError {
  return error instanceof ManagedCommunitySubgroupPreCreateError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function managedCommunitySubgroupProvisioningStageLabel(
  stage: ManagedCommunitySubgroupProvisioningStage
): string {
  switch (stage) {
    case 'create_candidate':
      return 'creating the atomically linked subgroup candidate';
    case 'register_standalone':
      return 'registering the subgroup candidate in managed scope';
    case 'reconcile_creator':
      return 'reconciling the required subgroup creator';
    case 'reconcile_attendees':
      return 'reconciling subgroup attendees';
    case 'link_parent':
      return 'verifying the subgroup parent community';
    case 'register_linked_child':
      return 'registering linked community child';
    case 'reconcile_settings':
      return 'reconciling subgroup settings';
    case 'reconcile_parent_policy':
      return 'reconciling parent community policy';
  }
}
