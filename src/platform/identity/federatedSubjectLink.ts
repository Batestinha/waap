import { stableWaIdentityIdSchema } from '../../../packages/plugin-sdk/src/identity-access';
export { federatedAccountIdSchema, stableWaIdentityIdSchema, topomareUserIdSchema } from '../../../packages/plugin-sdk/src/identity-access';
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
  'issuer' | 'subject' | 'accountId' | 'topomareUserId' | 'identityId' | 'verifiedAt' | 'revokedAt'
>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A link's account id: the generic column, or the Topomare UUID on links written before it existed. */
export function federatedLinkAccountId(link: Pick<FederatedSubjectLink, 'accountId' | 'topomareUserId'>): string {
  const accountId = link.accountId ?? link.topomareUserId;
  if (!accountId) throw new Error('Federated subject link has no account id.');
  return accountId;
}

/** Columns to write for an account id: Topomare UUIDs also fill the deprecated column for older readers. */
export function federatedAccountColumns(accountId: string): { accountId: string; topomareUserId: string | null } {
  return { accountId, topomareUserId: UUID.test(accountId) ? accountId.toLowerCase() : null };
}

/** Prisma filter matching links of one account at one subject, whichever column recorded it. */
export function federatedAccountWhere(accountId: string): { OR: Array<{ accountId: string } | { topomareUserId: string }> } {
  return { OR: [{ accountId }, ...(UUID.test(accountId) ? [{ topomareUserId: accountId.toLowerCase() }] : [])] };
}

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
