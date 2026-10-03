import { stableWaIdentityIdSchema, topomareUserIdSchema } from '../../../packages/plugin-sdk/src/identity-access';
export { stableWaIdentityIdSchema, topomareUserIdSchema } from '../../../packages/plugin-sdk/src/identity-access';
import type { FederatedSubjectLink } from '@prisma/client';
import { z } from 'zod';

export const federatedIssuerSchema = z.string().url();
export const federatedSubjectSchema = z.string().min(1).max(512);

export const federatedIdentityLookupSchema = z.object({
  issuer: federatedIssuerSchema,
  identityId: stableWaIdentityIdSchema
}).strict();

export const federatedSubjectLookupSchema = z.object({
  issuer: federatedIssuerSchema,
  subject: federatedSubjectSchema
}).strict();

export type FederatedIdentityLookup = z.infer<typeof federatedIdentityLookupSchema>;
export type FederatedSubjectLookup = z.infer<typeof federatedSubjectLookupSchema>;
export type FederatedSubjectLinkRecord = Pick<
  FederatedSubjectLink,
  'issuer' | 'subject' | 'topomareUserId' | 'identityId' | 'verifiedAt' | 'revokedAt'
>;

export class FederatedSubjectLinkUnavailableError extends Error {
  constructor(
    readonly issuer: string,
    readonly identityId: string,
    readonly reason: 'missing' | 'revoked'
  ) {
    super(`Federated subject link is ${reason} for identity ${identityId} at issuer ${issuer}.`);
    this.name = 'FederatedSubjectLinkUnavailableError';
  }
}
