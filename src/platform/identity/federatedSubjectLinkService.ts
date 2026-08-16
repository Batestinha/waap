import {
  federatedIdentityLookupSchema,
  federatedSubjectLookupSchema,
  FederatedSubjectLinkUnavailableError,
  type FederatedSubjectLinkRecord
} from './federatedSubjectLink';
import {
  FederatedSubjectLinkRepository,
  type FederatedSubjectLinkReader
} from './federatedSubjectLinkRepository';

export type ActiveFederatedSubjectLink = Omit<FederatedSubjectLinkRecord, 'revokedAt'> & {
  revokedAt: null;
};

/**
 * Final authority boundary for mapping a stable local WaIdentity to a central
 * subject. This service deliberately has no WhatsApp-address lookup path.
 */
export class FederatedSubjectLinkService {
  constructor(
    private readonly links: FederatedSubjectLinkReader = new FederatedSubjectLinkRepository()
  ) {}

  async resolveSubjectForIdentity(input: unknown): Promise<ActiveFederatedSubjectLink> {
    const lookup = federatedIdentityLookupSchema.parse(input);
    const link = await this.links.findByIdentity(lookup);
    if (!link) {
      throw new FederatedSubjectLinkUnavailableError(lookup.issuer, lookup.identityId, 'missing');
    }
    if (link.revokedAt !== null) {
      throw new FederatedSubjectLinkUnavailableError(lookup.issuer, lookup.identityId, 'revoked');
    }
    return { ...link, revokedAt: null };
  }

  async listActiveIdentitiesForSubject(input: unknown): Promise<ActiveFederatedSubjectLink[]> {
    const lookup = federatedSubjectLookupSchema.parse(input);
    const links = await this.links.findActiveBySubject(lookup);
    return links.map((link) => ({ ...link, revokedAt: null }));
  }
}
