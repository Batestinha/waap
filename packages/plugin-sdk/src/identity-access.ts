import { z } from 'zod';

export const stableWaIdentityIdSchema = z.string().min(1).max(255);
/** The person's account id at the issuer's service (Core API 0.3.53). */
export const federatedAccountIdSchema = z.string().min(1).max(255);
/** @deprecated Since Core API 0.3.53: use federatedAccountIdSchema; Topomare account ids are UUIDs. */
export const topomareUserIdSchema = z.string().uuid();

export interface VerifiedFederatedSubject {
  issuer: string;
  subject: string;
  /** The person's account id at the issuer's service (Core API 0.3.53). */
  accountId: string;
  /** @deprecated Since Core API 0.3.53: use accountId. Present only for Topomare-issued links. */
  topomareUserId?: string | undefined;
  identityId: string;
  verifiedAt: Date;
  revokedAt: null;
}

export interface PluginIdentityScopeMembership {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  groupId: string;
  groupWid: string;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  scopeLabel?: string | undefined;
  label: string;
  /** Raw enabled instance layers in inheritance order, for existing plugin-owned merge contracts. */
  enabledConfigLayers: Record<string, unknown>[];
}

/** Host-bound account, runtime and plugin access. This provides no address lookup or database handle. */
export interface PluginIdentityAccess {
  listEnabledScopeMemberships(identityId: string): Promise<PluginIdentityScopeMembership[]>;
  resolveSubjectForIdentity(input: { issuer: string; identityId: string }): Promise<VerifiedFederatedSubject>;
  /** Core API 0.3.25: whether the identity has a verified, unrevoked sign-in link with the runtime's own issuer. */
  hasLinkedAccount?(identityId: string): Promise<boolean>;
}
