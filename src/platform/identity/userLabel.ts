import type { UserRefToken, UserFacingText, UserFacingTextPart } from '../../../packages/plugin-sdk/src/user-text';
export type { UserRefToken, UserFacingText, UserFacingTextPart } from '../../../packages/plugin-sdk/src/user-text';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { TransportAdapter } from '../transport/transportTypes';
import {
  IdentityAddressService,
  type StableIdentityAddressResolution
} from './identityAddressService';

export interface UserLabelInput {
  wid: string;
  displayName?: string | null | undefined;
  transport?: Pick<TransportAdapter, 'getKnownContacts'> | undefined;
}

type UserLabelIdentityAddresses = Pick<
  IdentityAddressService,
  'contactLookupAddresses' | 'findByWid' | 'resolveStableIdentityById'
>;

export class UserLabelService {
  private readonly identityAddresses: UserLabelIdentityAddresses;

  constructor(
    db: PrismaClient = prisma,
    identityAddresses: UserLabelIdentityAddresses = new IdentityAddressService(db)
  ) {
    this.identityAddresses = identityAddresses;
  }

  async label(input: UserLabelInput): Promise<string> {
    return formatUserLabel(input.wid, await this.resolveDisplayName(input));
  }

  async render(text: UserFacingText, transport?: Pick<TransportAdapter, 'getKnownContacts'> | undefined): Promise<string> {
    if (typeof text === 'string') {
      return text;
    }

    const refs = text.filter(isUserRef);
    const unresolvedWids = refs
      .filter((ref) => !cleanDisplayName(ref.displayName))
      .map((ref) => ref.wid);
    const resolvedLabels = await this.labels(unresolvedWids, transport);

    return text.map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      const explicitLabel = cleanDisplayName(part.displayName);
      return explicitLabel ? formatUserLabel(part.wid, explicitLabel) : resolvedLabels.get(part.wid) ?? formatUserLabel(part.wid);
    }).join('');
  }

  async labels(wids: string[], transport?: Pick<TransportAdapter, 'getKnownContacts'> | undefined): Promise<Map<string, string>> {
    const uniqueWids = [...new Set(wids.filter(Boolean))];
    if (uniqueWids.length === 0) {
      return new Map();
    }

    const [identities, contacts] = await Promise.all([
      this.findIdentitiesForWids(uniqueWids),
      transport ? transport.getKnownContacts() : Promise.resolve([])
    ]);
    const contactNames = new Map(contacts.map((contact) => [contact.wid, cleanDisplayName(contact.displayName)]));
    const identityNames = new Map<string, string>();
    const identityContactNames = new Map<string, string>();
    const identityPhoneLabels = new Map<string, string>();
    const requested = new Set(uniqueWids);
    for (const identity of identities) {
      const aliases = this.identityAddresses.contactLookupAddresses(identity);
      const identityName = cleanDisplayName(identity.displayName);
      const contactName = aliases.map((wid) => contactNames.get(wid)).find(Boolean);
      const phoneLabel = formattedIdentityPhone(identity);
      for (const wid of aliases) {
        if (!requested.has(wid)) {
          continue;
        }
        if (identityName) {
          identityNames.set(wid, identityName);
        }
        if (contactName) {
          identityContactNames.set(wid, contactName);
        }
        if (phoneLabel) {
          identityPhoneLabels.set(wid, phoneLabel);
        }
      }
    }

    return new Map(
      uniqueWids.map((wid) => [
        wid,
        formatUserLabel(
          wid,
          identityNames.get(wid)
            ?? contactNames.get(wid)
            ?? identityContactNames.get(wid)
            ?? identityPhoneLabels.get(wid)
        )
      ])
    );
  }

  private async resolveDisplayName(input: UserLabelInput): Promise<string | undefined> {
    const explicitDisplayName = cleanDisplayName(input.displayName);
    if (explicitDisplayName) {
      return explicitDisplayName;
    }

    const identities = await this.findIdentitiesForWids([input.wid]);
    const identityDisplayName = identities.map((identity) => cleanDisplayName(identity.displayName)).find(Boolean);
    if (identityDisplayName) {
      return identityDisplayName;
    }

    if (!input.transport) {
      return identities.map(formattedIdentityPhone).find(Boolean);
    }
    const contacts = new Map((await input.transport.getKnownContacts()).map((row) => [row.wid, cleanDisplayName(row.displayName)]));
    const candidateWids = unique([
      input.wid,
      ...identities.flatMap((identity) => this.identityAddresses.contactLookupAddresses(identity))
    ]);
    return candidateWids.map((wid) => contacts.get(wid)).find(Boolean)
      ?? identities.map(formattedIdentityPhone).find(Boolean);
  }

  private async findIdentitiesForWids(wids: string[]): Promise<StableIdentityAddressResolution[]> {
    const uniqueWids = unique(wids.filter(Boolean));
    if (uniqueWids.length === 0) {
      return [];
    }
    const resolved = await Promise.all(uniqueWids.map(async (wid) => {
      const identity = await this.identityAddresses.findByWid(wid);
      return identity
        ? await this.identityAddresses.resolveStableIdentityById(identity.id, 'web')
        : undefined;
    }));
    const byIdentityId = new Map<string, StableIdentityAddressResolution>();
    for (const identity of resolved) {
      if (identity) {
        byIdentityId.set(identity.identityId, identity);
      }
    }
    return [...byIdentityId.values()];
  }
}

export function formatUserLabel(wid: string, displayName?: string | null | undefined): string {
  const cleanName = cleanDisplayName(displayName);
  if (!cleanName || cleanName === wid) {
    return wid;
  }
  return `${cleanName} (${wid})`;
}

export function userRef(wid: string, displayName?: string | null | undefined): UserRefToken {
  return {
    kind: 'user_ref',
    wid,
    ...(displayName ? { displayName } : {})
  };
}

function isUserRef(value: UserFacingTextPart): value is UserRefToken {
  return typeof value !== 'string' && value.kind === 'user_ref';
}

function formattedIdentityPhone(identity: StableIdentityAddressResolution): string | undefined {
  return identity.phoneNumber ? `+${identity.phoneNumber}` : undefined;
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/"/g, "'") : undefined;
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
