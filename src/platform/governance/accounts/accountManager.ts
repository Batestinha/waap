import {
  KnownAccessPlane,
  KnownAccessSourceKind,
  PermissionEffect,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityAccessService, type AccessPlane } from '../authz/accessPlanes';
import { KnownAccountService, type KnownAccountType } from '../authz/knownAccounts';
import type { TransportAdapter } from '../../transport/transportTypes';
import { UserLabelService, formatUserLabel } from '../../identity/userLabel';
import { IdentityResolver } from '../../identity/identityResolver';
import { ContactCacheService } from '../authz/contactCache';
import { resolveBotProfileId } from '../../tenancy/botProfileTenant';

export const KNOWN_TYPES = ['bot_admin', 'bot_group', 'bot_contact'] as const;
export const ACCESS_PLANES = ['bot_admin', 'group_admin', 'group_member'] as const;
export const ACCESS_INVENTORY_HEADER = 'displayname|lid|knowntype|access-plane';

export type KnownTypeFilter = (typeof KNOWN_TYPES)[number];
export type AccessPlaneFilter = (typeof ACCESS_PLANES)[number];

const GROUP_ACCESS_PLANES = [KnownAccessPlane.GROUP_ADMIN, KnownAccessPlane.GROUP_MEMBER];
const MANAGED_GROUP_SOURCES = [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER];
const GROUP_ADMIN_PERMISSION_PREFIXES = ['group.', 'plugin.', 'permission.'];

export interface AccessProfileInput {
  wid: string;
  transport?: TransportAdapter | undefined;
  scopeId?: string | undefined;
  groupId?: string | undefined;
}

export interface AccessProfile {
  wid: string;
  label: string;
  displayName?: string | null | undefined;
  known: boolean;
  strongestKnownType?: KnownAccountType | undefined;
  knownTypes: KnownAccountType[];
  accessPlanes: AccessPlane[];
  isBotContact: boolean;
}

export class AccountManager {
  private readonly access: IdentityAccessService;
  private readonly knownAccounts: KnownAccountService;
  private readonly userLabels: UserLabelService;
  private readonly identityResolver: IdentityResolver;
  private readonly contacts: ContactCacheService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId()
  ) {
    this.access = new IdentityAccessService(db, botProfileId);
    this.contacts = new ContactCacheService(db);
    this.knownAccounts = new KnownAccountService(db, this.access, this.contacts);
    this.userLabels = new UserLabelService(db);
    this.identityResolver = new IdentityResolver(db);
  }

  async profile(input: AccessProfileInput): Promise<AccessProfile> {
    const [identity, classification, isBotContact] = await Promise.all([
      this.identityResolver.findByWid(input.wid),
      this.knownAccounts.classify(input),
      this.contacts.isKnownContact(input.wid, input.transport)
    ]);

    const knownTypes: KnownAccountType[] = [];
    if (classification.accessPlanes.includes('bot_admin')) {
      knownTypes.push('bot_admin');
    }
    if (await this.hasBotGroupRelationship(input.wid, classification.accessPlanes, input.groupId)) {
      knownTypes.push('bot_group');
    }
    if (isBotContact) {
      knownTypes.push('bot_contact');
    }

    return {
      wid: input.wid,
      label: await this.userLabels.label({
        wid: input.wid,
        displayName: identity?.displayName,
        transport: input.transport
      }),
      displayName: identity?.displayName,
      known: classification.known,
      strongestKnownType: classification.type,
      knownTypes,
      accessPlanes: classification.accessPlanes,
      isBotContact
    };
  }

  async formatProfile(input: AccessProfileInput): Promise<string> {
    return formatProfile(await this.profile(input));
  }

  async explain(input: AccessProfileInput): Promise<string> {
    const profile = await this.profile(input);
    const sources = await this.sourceLines(input.wid);
    return [
      formatProfile(profile),
      'precedence=bot_admin > bot_group > bot_contact',
      sources.length > 0 ? ['sources:', ...sources.map((line) => `- ${line}`)].join('\n') : 'sources=none'
    ].join('\n');
  }

  async sourceLines(wid: string): Promise<string[]> {
    const identityBase = await this.identityResolver.findByWid(wid);
    const identity = identityBase
      ? await this.db.waIdentity.findUnique({
          where: { id: identityBase.id },
          include: {
            subowners: {
              where: { botProfileId: this.botProfileId },
              take: 1
            },
            aliases: { select: { wid: true } },
            accessRecords: {
              where: { botProfileId: this.botProfileId },
              include: { scope: true, group: true },
              orderBy: [{ active: 'desc' }, { lastSeenAt: 'desc' }]
            },
            roleAssignments: {
              where: { scope: { botProfileId: this.botProfileId } },
              include: { role: true, scope: true },
              orderBy: { createdAt: 'desc' }
            },
            permissionOverrides: {
              where: { scope: { botProfileId: this.botProfileId } },
              include: { permission: true, scope: true },
              orderBy: { createdAt: 'desc' }
            }
          }
        })
      : null;

    if (!identity) {
      return [];
    }

    const lines: string[] = [];
    const candidateWids = [...new Set([wid, identity.wid, ...identity.aliases.map((alias) => alias.wid)])];
    const owner = await this.db.botAccount.findFirst({
      where: { profiles: { some: { id: this.botProfileId } }, boundWid: { in: candidateWids } }
    });
    if (owner) {
      lines.push(`active bot_admin via owner botProfile=${owner.id}`);
    }
    const subowner = identity.subowners[0];
    if (subowner) {
      lines.push(`${subowner.status === 'ACTIVE' ? 'active' : 'inactive'} bot_admin via subowner since=${subowner.createdAt.toISOString()}`);
    }

    for (const record of identity.accessRecords) {
      lines.push(
        [
          record.active ? 'active' : 'inactive',
          fromDbPlane(record.plane),
          `via ${formatSourceKind(record.sourceKind)}`,
          record.sourceId ? `source=${record.sourceId}` : undefined,
          record.scope ? `scope=${record.scope.name}(${record.scope.id})` : record.scopeId ? `scope=${record.scopeId}` : undefined,
          record.group ? `group=${record.group.displayName}(${record.group.chatId})` : record.groupId ? `group=${record.groupId}` : undefined,
          `lastSeen=${record.lastSeenAt.toISOString()}`
        ].filter(Boolean).join(' ')
      );
    }

    const now = new Date();
    for (const assignment of identity.roleAssignments) {
      const active = !assignment.revokedAt && (!assignment.expiresAt || assignment.expiresAt > now);
      lines.push(
        [
          active ? 'active' : 'inactive',
          `role=${assignment.role.name}`,
          `scope=${assignment.scope.name}(${assignment.scope.id})`,
          assignment.expiresAt ? `expires=${assignment.expiresAt.toISOString()}` : undefined
        ].filter(Boolean).join(' ')
      );
    }

    for (const override of identity.permissionOverrides) {
      const active = !override.expiresAt || override.expiresAt > now;
      lines.push(
        [
          active ? 'active' : 'inactive',
          `override=${override.effect.toLowerCase()}`,
          `permission=${override.permission.action}`,
          `scope=${override.scope.name}(${override.scope.id})`,
          override.expiresAt ? `expires=${override.expiresAt.toISOString()}` : undefined
        ].filter(Boolean).join(' ')
      );
    }

    return [...new Set(lines)];
  }

  async listKnownType(type: KnownTypeFilter, transport: TransportAdapter): Promise<string[]> {
    const candidates = await this.knownTypeCandidates(type, transport);
    const rows: string[] = [];
    for (const candidate of candidates) {
      const profile = await this.profile({ wid: candidate.wid, transport });
      if (profile.strongestKnownType === type) {
        rows.push(formatAccountRow(profile));
      }
    }
    return [...new Set(rows)].sort();
  }

  async listKnownAccounts(transport: TransportAdapter): Promise<string[]> {
    await this.contacts.refresh(transport);
    const contacts = await this.contacts.activeContacts(transport);
    const contactNames = new Map(contacts.map((contact) => [contact.wid, contact.displayName]));
    const contactWids = new Set(contacts.map((contact) => contact.wid));
    const cachedContactTransport = {
      getKnownContacts: async () => contacts,
      isKnownContact: async (wid: string) => contactWids.has(wid)
    } as TransportAdapter;
    const candidates = [
      ...(await this.knownTypeCandidates('bot_admin', cachedContactTransport)),
      ...(await this.knownTypeCandidates('bot_group', cachedContactTransport)),
      ...contacts.map((contact) => ({ wid: contact.wid }))
    ];
    const rows: string[] = [];
    const seen = new Set<string>();

    for (const candidate of candidates) {
      const profile = await this.profile({ wid: candidate.wid, transport: cachedContactTransport });
      if (!profile.known || !profile.strongestKnownType) {
        continue;
      }

      const identity = await this.identityResolver.findWithAliases(profile.wid);
      const identityKey = identity?.id ?? profile.wid;
      if (seen.has(identityKey)) {
        continue;
      }
      seen.add(identityKey);

      const allWids = [identity?.wid, ...(identity?.aliases.map((alias) => alias.wid) ?? []), profile.wid].filter(
        (wid): wid is string => Boolean(wid)
      );
      const lid = allWids.find((wid) => wid.endsWith('@lid')) ?? profile.wid;
      rows.push(formatAccountInventoryRow({
        displayName: profile.displayName ?? firstDisplayName(allWids, contactNames) ?? '',
        lid,
        knownType: profile.strongestKnownType,
        accessPlanes: profile.accessPlanes
      }));
    }

    return rows.sort();
  }

  async listAccessPlane(plane: AccessPlaneFilter, scopeId?: string | undefined): Promise<string[]> {
    const identities = await this.accessPlaneIdentities(plane, scopeId);
    const rows = identities.map((identity) => {
      return formatUserLabel(identity.wid, identity.displayName);
    });
    return [...new Set(rows)].sort();
  }

  async refreshGroup(chatId: string, transport: TransportAdapter): Promise<number> {
    const participants = await transport.getGroupParticipants(chatId);
    return this.access.syncManagedGroupParticipants(chatId, participants);
  }

  async refreshContacts(transport: TransportAdapter): Promise<number> {
    return this.contacts.refresh(transport);
  }

  private async knownTypeCandidates(type: KnownTypeFilter, transport: TransportAdapter): Promise<Array<{ wid: string }>> {
    if (type === 'bot_contact') {
      await this.contacts.refresh(transport);
      return (await this.contacts.activeContacts(transport)).map((contact) => ({ wid: contact.wid }));
    }

    if (type === 'bot_admin') {
      const [owners, subowners, records] = await Promise.all([
        this.db.botAccount.findMany({
          where: { profiles: { some: { id: this.botProfileId } }, boundWid: { not: null } },
          select: { boundWid: true }
        }),
        this.db.subowner.findMany({
          where: { botProfileId: this.botProfileId, status: 'ACTIVE' },
          include: { identity: true }
        }),
        this.db.identityAccessRecord.findMany({
          where: { botProfileId: this.botProfileId, active: true, plane: KnownAccessPlane.BOT_ADMIN },
          include: { identity: true }
        })
      ]);
      return [
        ...owners.flatMap((owner) => owner.boundWid ? [{ wid: owner.boundWid }] : []),
        ...subowners.map((subowner) => ({ wid: subowner.identity.wid })),
        ...records.map((record) => ({ wid: record.identity.wid }))
      ];
    }

    const [records, overrides] = await Promise.all([
      this.db.identityAccessRecord.findMany({
        where: {
          active: true,
          botProfileId: this.botProfileId,
          OR: [
            { plane: { in: GROUP_ACCESS_PLANES } },
            { sourceKind: { in: MANAGED_GROUP_SOURCES } }
          ]
        },
        include: { identity: true }
      }),
      this.db.permissionOverride.findMany({
        where: {
                  effect: PermissionEffect.ALLOW,
                  scope: { botProfileId: this.botProfileId },
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          permission: {
            OR: GROUP_ADMIN_PERMISSION_PREFIXES.map((prefix) => ({ action: { startsWith: prefix } }))
          }
        },
        include: { identity: true }
      })
    ]);
    return [
      ...records.map((record) => ({ wid: record.identity.wid })),
      ...overrides.map((override) => ({ wid: override.identity.wid }))
    ];
  }

  private async accessPlaneIdentities(plane: AccessPlaneFilter, scopeId?: string | undefined): Promise<Array<{ wid: string; displayName: string | null }>> {
    const dbPlane = toDbPlane(plane);
    const byAccessRecord = await this.db.waIdentity.findMany({
      where: {
        accessRecords: {
          some: {
            active: true,
            botProfileId: this.botProfileId,
            plane: dbPlane,
            ...(scopeId ? { OR: [{ scopeId }, { scopeId: null }] } : {})
          }
        }
      },
      select: { wid: true, displayName: true }
    });

    if (plane !== 'bot_admin') {
      const byOverride = plane === 'group_admin'
        ? await this.db.waIdentity.findMany({
            where: {
              permissionOverrides: {
                some: {
                  effect: PermissionEffect.ALLOW,
                  scope: { botProfileId: this.botProfileId },
                  ...(scopeId ? { scopeId } : {}),
                  OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
                  permission: {
                    OR: GROUP_ADMIN_PERMISSION_PREFIXES.map((prefix) => ({ action: { startsWith: prefix } }))
                  }
                }
              }
            },
            select: { wid: true, displayName: true }
          })
        : [];
      return [...byAccessRecord, ...byOverride];
    }

    const [owners, subowners] = await Promise.all([
      this.db.botAccount.findMany({
        where: { profiles: { some: { id: this.botProfileId } }, boundWid: { not: null } },
        select: { boundWid: true }
      }),
      this.db.subowner.findMany({
        where: { botProfileId: this.botProfileId, status: 'ACTIVE' },
        include: { identity: true }
      })
    ]);

    return [
      ...byAccessRecord,
      ...owners.flatMap((owner) => owner.boundWid ? [{ wid: owner.boundWid, displayName: null }] : []),
      ...subowners.map((subowner) => ({
        wid: subowner.identity.wid,
        displayName: subowner.identity.displayName
      }))
    ];
  }

  private async hasBotGroupRelationship(wid: string, accessPlanes: AccessPlane[], groupId?: string | undefined): Promise<boolean> {
    if (accessPlanes.includes('group_admin') || accessPlanes.includes('group_member')) {
      return true;
    }

    const identity = await this.identityResolver.findByWid(wid);
    if (!identity) {
      return false;
    }

    return Boolean(
      await this.db.identityAccessRecord.findFirst({
        where: {
          identityId: identity.id,
          botProfileId: this.botProfileId,
          active: true,
          sourceKind: { in: MANAGED_GROUP_SOURCES },
          ...(groupId ? { groupId } : {})
        }
      })
    );
  }
}

export function normalizeKnownType(value: string | undefined): KnownTypeFilter | null {
  const normalized = normalizeToken(value);
  return isKnownType(normalized) ? normalized : null;
}

export function normalizeAccessPlane(value: string | undefined): AccessPlaneFilter | null {
  const normalized = normalizeToken(value);
  return isAccessPlane(normalized) ? normalized : null;
}

export function formatProfile(profile: AccessProfile): string {
  return [
    `user=${profile.label}`,
    `known=${profile.known}`,
    `strongestKnownType=${profile.strongestKnownType ?? 'none'}`,
    `knownTypes=${profile.knownTypes.length > 0 ? profile.knownTypes.join(',') : 'none'}`,
    `accessPlanes=${profile.accessPlanes.length > 0 ? profile.accessPlanes.join(',') : 'none'}`,
    `botContact=${profile.isBotContact}`
  ].filter(Boolean).join('\n');
}

function formatAccountRow(profile: AccessProfile): string {
  return `${profile.label} planes=${profile.accessPlanes.join(',') || 'none'}`;
}

function formatAccountInventoryRow(input: {
  displayName: string;
  lid: string;
  knownType: KnownAccountType;
  accessPlanes: AccessPlane[];
}): string {
  return [
    formatInventoryCell(input.displayName),
    formatInventoryCell(input.lid),
    input.knownType,
    input.accessPlanes.join(',') || 'none'
  ].join('|');
}

function formatInventoryCell(value: string): string {
  return value.replace(/[|\r\n]/g, ' ').trim();
}

function firstDisplayName(wids: string[], contactNames: Map<string, string | undefined>): string | undefined {
  for (const wid of wids) {
    const displayName = contactNames.get(wid)?.trim();
    if (displayName) {
      return displayName;
    }
  }
  return undefined;
}

function normalizeToken(value: string | undefined): string {
  return value?.trim().toLowerCase().replace(/-/g, '_') ?? '';
}

function isKnownType(value: string): value is KnownTypeFilter {
  return KNOWN_TYPES.includes(value as KnownTypeFilter);
}

function isAccessPlane(value: string): value is AccessPlaneFilter {
  return ACCESS_PLANES.includes(value as AccessPlaneFilter);
}

function toDbPlane(plane: AccessPlaneFilter): KnownAccessPlane {
  switch (plane) {
    case 'bot_admin':
      return KnownAccessPlane.BOT_ADMIN;
    case 'group_admin':
      return KnownAccessPlane.GROUP_ADMIN;
    case 'group_member':
      return KnownAccessPlane.GROUP_MEMBER;
  }
}

function fromDbPlane(plane: KnownAccessPlane): AccessPlane {
  switch (plane) {
    case KnownAccessPlane.BOT_ADMIN:
      return 'bot_admin';
    case KnownAccessPlane.GROUP_ADMIN:
      return 'group_admin';
    case KnownAccessPlane.GROUP_MEMBER:
      return 'group_member';
  }
}

function formatSourceKind(sourceKind: KnownAccessSourceKind): string {
  return sourceKind.toLowerCase();
}
