import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { TransportAdapter } from '../transport/transportTypes';

export interface UserLabelInput {
  wid: string;
  displayName?: string | null | undefined;
  transport?: Pick<TransportAdapter, 'getKnownContacts'> | undefined;
}

export interface UserRefToken {
  kind: 'user_ref';
  wid: string;
  displayName?: string | null | undefined;
}

export type UserFacingTextPart = string | UserRefToken;
export type UserFacingText = string | UserFacingTextPart[];

export class UserLabelService {
  constructor(private readonly db: PrismaClient = prisma) {}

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

    const identityModel = (this.db as PrismaClient & { waIdentity?: PrismaClient['waIdentity'] }).waIdentity;
    const [identities, contacts] = await Promise.all([
      identityModel?.findMany ? identityModel.findMany({
        where: { wid: { in: uniqueWids } },
        select: { wid: true, displayName: true }
      }).catch(() => []) : Promise.resolve([]),
      transport ? transport.getKnownContacts() : Promise.resolve([])
    ]);
    const identityNames = new Map(identities.map((identity) => [identity.wid, cleanDisplayName(identity.displayName)]));
    const contactNames = new Map(contacts.map((contact) => [contact.wid, cleanDisplayName(contact.displayName)]));

    return new Map(
      uniqueWids.map((wid) => [
        wid,
        formatUserLabel(wid, identityNames.get(wid) ?? contactNames.get(wid))
      ])
    );
  }

  private async resolveDisplayName(input: UserLabelInput): Promise<string | undefined> {
    const explicitDisplayName = cleanDisplayName(input.displayName);
    if (explicitDisplayName) {
      return explicitDisplayName;
    }

    const identityModel = (this.db as PrismaClient & { waIdentity?: PrismaClient['waIdentity'] }).waIdentity;
    const identity = identityModel?.findUnique ? await identityModel.findUnique({
      where: { wid: input.wid },
      select: { displayName: true }
    }).catch(() => null) : null;
    const identityDisplayName = cleanDisplayName(identity?.displayName);
    if (identityDisplayName) {
      return identityDisplayName;
    }

    if (!input.transport) {
      return undefined;
    }
    const contact = (await input.transport.getKnownContacts()).find((row) => row.wid === input.wid);
    return cleanDisplayName(contact?.displayName);
  }
}

export function formatUserLabel(wid: string, displayName?: string | null | undefined): string {
  const cleanName = cleanDisplayName(displayName);
  const fallback = cleanName ?? phoneNumberFromWid(wid);
  if (!fallback || fallback === wid) {
    return wid;
  }
  return `${fallback} (${wid})`;
}

export function userRef(wid: string, displayName?: string | null | undefined): UserRefToken {
  return {
    kind: 'user_ref',
    wid,
    ...(displayName ? { displayName } : {})
  };
}

export function phoneNumberFromWid(wid: string): string | null {
  const user = wid.split('@')[0];
  return user && /^\d+$/.test(user) ? `+${user}` : null;
}

function isUserRef(value: UserFacingTextPart): value is UserRefToken {
  return typeof value !== 'string' && value.kind === 'user_ref';
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/"/g, "'") : undefined;
}
