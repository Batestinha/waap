import {
  EnrollmentStatus,
  KnownAccessPlane,
  KnownAccessSourceKind,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { IdentityAccessService, type AccessPlane } from '../authz/accessPlanes';
import { KnownAccountService, type KnownAccountType } from '../authz/knownAccounts';
import type { TransportAdapter } from '../../transport/transportTypes';
import { UserLabelService, formatUserLabel } from '../../identity/userLabel';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { ContactCacheService } from '../authz/contactCache';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';

export const KNOWN_TYPES = ['bot_admin', 'bot_group', 'bot_contact'] as const;
export const ACCESS_PLANES = ['bot_admin', 'group_admin', 'group_member'] as const;
export const ACCESS_INVENTORY_HEADER = 'displayname|lid|knowntype|access-plane';

export type KnownTypeFilter = (typeof KNOWN_TYPES)[number];
export type AccessPlaneFilter = (typeof ACCESS_PLANES)[number];

const MANAGED_GROUP_SOURCES = [KnownAccessSourceKind.MANAGED_GROUP_ADMIN, KnownAccessSourceKind.MANAGED_GROUP_MEMBER];

type InventoryAccessPlane = AccessPlane | 'none';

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

export interface KnownAccountScopeRole {
  scopeId: string;
  scopeName: string;
  groupId: string;
  groupWid: string;
  groupDisplayName: string;
  roleName?: string | undefined;
}

export interface KnownAccountInventoryRow {
  identityId: string;
  displayName: string;
  phoneNumber?: string | undefined;
  wid: string;
  lid: string;
  knownType: KnownAccountType;
  accessPlane: InventoryAccessPlane;
  accessPlanes: AccessPlane[];
  scopesAndRoles: KnownAccountScopeRole[];
  botContact: boolean;
}

export interface GroupParticipantSyncSummary {
  groupId: string;
  groupWid: string;
  groupDisplayName: string;
  enrollmentStatus: string;
  participantsSyncedAt?: Date | undefined;
  participantSyncStatus?: string | undefined;
  participantSyncError?: string | undefined;
}

export interface KnownAccountInventory {
  knownTypes: KnownAccountType[];
  accessPlanes: InventoryAccessPlane[];
  roles: string[];
  groupParticipantSync: GroupParticipantSyncSummary[];
  rows: KnownAccountInventoryRow[];
}

export class AccountManager {
  private readonly access: IdentityAccessService;
  private readonly knownAccounts: KnownAccountService;
  private readonly userLabels: UserLabelService;
  private readonly identityAddresses: IdentityAddressService;
  private readonly contacts: ContactCacheService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId)
  ) {
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.contacts = new ContactCacheService(db, whatsAppAccountId);
    this.knownAccounts = new KnownAccountService(db, this.access, this.contacts);
    this.userLabels = new UserLabelService(db);
    this.identityAddresses = new IdentityAddressService(db);
  }

  async profile(input: AccessProfileInput): Promise<AccessProfile> {
    const identityAddress = await this.identityAddresses.resolve(input.wid);
    const [identity, classification, isBotContact] = await Promise.all([
      this.identityAddresses.findByWid(input.wid),
      this.knownAccounts.classify(input),
      this.contacts.isKnownContact(identityAddress.addressBookWid, input.transport)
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
    const identityAddress = await this.identityAddresses.resolve(wid);
    const identity = identityAddress.identityId
      ? await this.db.waIdentity.findUnique({
          where: { id: identityAddress.identityId },
          include: {
            subowners: {
              where: { whatsAppAccountId: this.whatsAppAccountId },
              take: 1
            },
            accessRecords: {
              where: { runtimeBindingId: this.runtimeBindingId, sourceKind: { in: MANAGED_GROUP_SOURCES } },
              include: { scope: true, group: true },
              orderBy: [{ active: 'desc' }, { lastSeenAt: 'desc' }]
            },
            roleAssignments: {
              where: { scope: { whatsAppAccountId: this.whatsAppAccountId } },
              include: { role: true, scope: true },
              orderBy: { createdAt: 'desc' }
            },
            permissionOverrides: {
              where: { scope: { whatsAppAccountId: this.whatsAppAccountId } },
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
    const owner = await this.boundOwnerSessionForIdentity(identity.id);
    if (owner) {
      lines.push(`active account ownership via session whatsAppAccount=${owner.id}`);
    }
    const subowner = identity.subowners[0];
    if (subowner) {
      lines.push(`${subowner.status === 'ACTIVE' ? 'active' : 'inactive'} account delegation via subowner since=${subowner.createdAt.toISOString()}`);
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
      const identityAddress = await this.identityAddresses.resolve(candidate.wid);
      if (!identityAddress.identityId) {
        continue;
      }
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

      const identityAddress = await this.identityAddresses.resolve(profile.wid);
      if (!identityAddress.identityId || seen.has(identityAddress.identityId)) {
        continue;
      }
      seen.add(identityAddress.identityId);

      const accountWids = this.identityAddresses.contactLookupAddresses(identityAddress);
      if (accountWids.length === 0) {
        continue;
      }
      const lid = identityAddress.lidWid ?? identityAddress.addressBookWid;
      rows.push(formatAccountInventoryRow({
        displayName: accountInventoryDisplayName(profile.displayName, profile.wid, accountWids, contactNames),
        lid,
        knownType: profile.strongestKnownType,
        accessPlanes: profile.accessPlanes
      }));
    }

    return rows.sort();
  }

  /** Resolve governance only for the contact the operator is inspecting. */
  async contactAccessDetail(wid: string, transport: TransportAdapter) {
    const address = await this.identityAddresses.resolve(wid);
    const [profile, sources, scopesAndRoles] = await Promise.all([
      this.profile({ wid, transport }),
      this.sourceLines(wid),
      address.identityId ? this.scopesAndRoles(address.identityId) : Promise.resolve([])
    ]);
    return {
      ...profile,
      ...(address.phoneNumber ? { phoneNumber: address.phoneNumber } : {}),
      sources,
      scopesAndRoles
    };
  }

  async listKnownAccountInventory(
    transport: TransportAdapter,
    options: { refreshContacts?: boolean | undefined; concurrency?: number | undefined } = {}
  ): Promise<KnownAccountInventory> {
    // A transport that already reads the contact cache has nothing to refresh: re-upserting every
    // contact it returned only rewrote the same rows (and cost seconds) on every console visit.
    if (options.refreshContacts !== false) {
      await this.contacts.refresh(transport);
    }
    const contacts = await this.contacts.activeContacts(transport);
    const contactNames = new Map(contacts.map((contact) => [contact.wid, contact.displayName]));
    const contactWids = new Set(contacts.map((contact) => contact.wid));
    const cachedContactTransport = {
      getKnownContacts: async () => contacts,
      isKnownContact: async (wid: string) => contactWids.has(wid)
    } as TransportAdapter;
    const candidateWids = [...new Set([
      ...(await this.knownTypeCandidates('bot_admin', cachedContactTransport)),
      ...(await this.knownTypeCandidates('bot_group', cachedContactTransport)),
      ...contacts.map((contact) => ({ wid: contact.wid }))
    ].map((candidate) => candidate.wid).filter(Boolean))];
    const roles = await this.db.role.findMany({
      where: { builtIn: false },
      select: { name: true },
      orderBy: { name: 'asc' }
    });
    const groupParticipantSync = await this.groupParticipantSyncSummary();
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 6, 16));

    // Profiles are independent reads; resolve them a few at a time, then keep the first row per
    // identity in candidate order, exactly as the sequential walk did.
    const resolved = await mapWithConcurrency(candidateWids, concurrency, async (wid) => {
      const profile = await this.profile({ wid, transport: cachedContactTransport });
      if (!profile.known || !profile.strongestKnownType) {
        return null;
      }
      const identityAddress = await this.identityAddresses.resolve(profile.wid);
      if (!identityAddress.identityId) {
        return null;
      }
      return { profile, identityAddress };
    });
    const seen = new Set<string>();
    const unique: Array<NonNullable<(typeof resolved)[number]>> = [];
    for (const entry of resolved) {
      if (!entry || seen.has(entry.identityAddress.identityId!)) {
        continue;
      }
      seen.add(entry.identityAddress.identityId!);
      if (this.identityAddresses.contactLookupAddresses(entry.identityAddress).length === 0) {
        continue;
      }
      unique.push(entry);
    }
    const rows: KnownAccountInventoryRow[] = await mapWithConcurrency(unique, concurrency, async ({ profile, identityAddress }) => ({
      identityId: identityAddress.identityId!,
      displayName: accountInventoryDisplayName(profile.displayName, profile.wid, this.identityAddresses.contactLookupAddresses(identityAddress), contactNames),
      ...(identityAddress.phoneNumber ? { phoneNumber: identityAddress.phoneNumber } : {}),
      wid: identityAddress.addressBookWid,
      lid: identityAddress.lidWid ?? '',
      knownType: profile.strongestKnownType!,
      accessPlane: strongestAccessPlane(profile.accessPlanes),
      accessPlanes: profile.accessPlanes,
      scopesAndRoles: await this.scopesAndRoles(identityAddress.identityId!),
      botContact: profile.isBotContact
    }));

    return {
      knownTypes: [...KNOWN_TYPES],
      accessPlanes: ['none', 'group_admin', 'group_member'],
      roles: roles.map((role) => role.name),
      groupParticipantSync,
      rows: rows.sort(compareInventoryRows)
    };
  }

  async forgetSavedContact(wid:string):Promise<void> {
    const address=await this.identityAddresses.resolve(wid);
    await this.db.whatsAppAccountContact.updateMany({where:{whatsAppAccountId:this.whatsAppAccountId,wid:{in:this.identityAddresses.contactLookupAddresses(address)}},data:{active:false,lastRefreshAt:new Date()}});
  }

  async listAccessPlane(plane: AccessPlaneFilter, scopeId?: string | undefined): Promise<string[]> {
    const identities = await this.accessPlaneIdentities(plane, scopeId);
    const rows = identities.map((identity) => {
      return formatUserLabel(identity.wid, identity.displayName);
    });
    return [...new Set(rows)].sort();
  }

  async refreshGroup(chatId: string, transport: TransportAdapter): Promise<number> {
    try {
      const participants = await transport.getGroupParticipants(chatId);
      return await this.access.syncManagedGroupParticipants(chatId, participants, transport);
    } catch (error) {
      await this.markParticipantSyncFailed(chatId, error);
      throw error;
    }
  }

  async refreshContacts(transport: TransportAdapter): Promise<number> {
    return this.contacts.refresh(transport);
  }

  private async groupParticipantSyncSummary(): Promise<GroupParticipantSyncSummary[]> {
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      select: {
        id: true,
        chatId: true,
        displayName: true,
        enrollmentStatus: true,
        participantsSyncedAt: true,
        participantSyncStatus: true,
        participantSyncError: true
      },
      orderBy: { displayName: 'asc' }
    });
    return groups.map((group) => ({
      groupId: group.id,
      groupWid: group.chatId,
      groupDisplayName: group.displayName,
      enrollmentStatus: group.enrollmentStatus,
      participantsSyncedAt: group.participantsSyncedAt ?? undefined,
      participantSyncStatus: group.participantSyncStatus ?? undefined,
      participantSyncError: group.participantSyncError ?? undefined
    }));
  }

  private async markParticipantSyncFailed(chatId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.db.groupRegistry.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      data: {
        participantSyncStatus: 'failed',
        participantSyncError: message.slice(0, 500)
      }
    });
  }

  private async knownTypeCandidates(type: KnownTypeFilter, transport: TransportAdapter): Promise<Array<{ wid: string }>> {
    if (type === 'bot_contact') {
      await this.contacts.refresh(transport);
      return (await this.contacts.activeContacts(transport)).map((contact) => ({ wid: contact.wid }));
    }

    if (type === 'bot_admin') {
      const [owners, subowners] = await Promise.all([
        this.db.whatsAppSession.findMany({
          where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { not: null } },
          select: { wid: true }
        }),
        this.db.subowner.findMany({
          where: { whatsAppAccountId: this.whatsAppAccountId, status: 'ACTIVE' },
          include: { identity: true }
        }),

      ]);
      return [
        ...owners.flatMap((owner) => owner.wid ? [{ wid: owner.wid }] : []),
        ...subowners.map((subowner) => ({ wid: subowner.identity.wid })),
      ];
    }

    const records = await this.db.identityAccessRecord.findMany({
      where: { active: true, runtimeBindingId: this.runtimeBindingId, sourceKind: { in: MANAGED_GROUP_SOURCES },
        group: { is: { enrollmentStatus: EnrollmentStatus.ENROLLED } } },
      select: { identity: { select: { wid: true } } }
    });
    return records.map(record => ({ wid: record.identity.wid }));
  }

  private async accessPlaneIdentities(plane: AccessPlaneFilter, scopeId?: string | undefined): Promise<Array<{ wid: string; displayName: string | null }>> {
    if (plane !== 'bot_admin') {
      return this.db.waIdentity.findMany({
        where: { accessRecords: { some: { runtimeBindingId: this.runtimeBindingId, active: true,
          sourceKind: plane === 'group_admin' ? KnownAccessSourceKind.MANAGED_GROUP_ADMIN : { in: MANAGED_GROUP_SOURCES },
          group: { is: { enrollmentStatus: EnrollmentStatus.ENROLLED, ...(scopeId ? { chatProfiles: { some: { botProfileId: scopeId } } } : {}) } }
        } } },
        select: { wid: true, displayName: true }
      });
    }
    const [owners, subowners] = await Promise.all([
      this.db.whatsAppSession.findMany({
        where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { not: null } },
        select: { wid: true }
      }),
      this.db.subowner.findMany({
        where: { whatsAppAccountId: this.whatsAppAccountId, status: 'ACTIVE' },
        include: { identity: true }
      })
    ]);

    return [
      ...owners.flatMap((owner) => owner.wid ? [{ wid: owner.wid, displayName: null }] : []),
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

    const identity = await this.identityAddresses.findByWid(wid);
    if (!identity) {
      return false;
    }

    return Boolean(
      await this.db.identityAccessRecord.findFirst({
        where: {
          identityId: identity.id,
          runtimeBindingId: this.runtimeBindingId,
          active: true,
          sourceKind: { in: MANAGED_GROUP_SOURCES },
          ...(groupId ? { groupId } : {})
        }
      })
    );
  }

  private async boundOwnerSessionForIdentity(identityId: string): Promise<{ id: string } | null> {
    const session = await this.db.whatsAppSession.findFirst({
      where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { not: null } },
      select: { id: true, wid: true }
    });
    if (!session?.wid) {
      return null;
    }
    const ownerIdentity = await this.identityAddresses.findByWid(session.wid);
    return ownerIdentity?.id === identityId ? { id: session.id } : null;
  }

  private async scopesAndRoles(identityId: string): Promise<KnownAccountScopeRole[]> {
    const [records, assignments] = await Promise.all([
      this.db.identityAccessRecord.findMany({
        where: {
          identityId,
          runtimeBindingId: this.runtimeBindingId,
          active: true,
          sourceKind: { in: MANAGED_GROUP_SOURCES },
          group: { is: { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
        },
        include: {
          group: {
            include: {
              chatProfiles: {
                include: {
                  botProfile: { select: { id: true, name: true } }
                }
              }
            }
          }
        },
        orderBy: { lastSeenAt: 'desc' }
      }),
      this.db.roleAssignment.findMany({
        where: {
          identityId,
          revokedAt: null,
          scope: { whatsAppAccountId: this.whatsAppAccountId },
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }]
        },
        include: {
          role: { select: { name: true } },
          scope: { select: { id: true, name: true } }
        },
        orderBy: { createdAt: 'desc' }
      })
    ]);
    const roleByScope = new Map<string, string>();
    for (const assignment of assignments) {
      if (!roleByScope.has(assignment.scopeId)) {
        roleByScope.set(assignment.scopeId, assignment.role.name);
      }
    }

    const rows = new Map<string, KnownAccountScopeRole>();
    for (const record of records) {
      if (!record.group) {
        continue;
      }
      for (const link of record.group.chatProfiles) {
        rows.set(link.botProfile.id, {
          scopeId: link.botProfile.id,
          scopeName: link.botProfile.name,
          groupId: record.group.id,
          groupWid: record.group.chatId,
          groupDisplayName: record.group.displayName,
          roleName: roleByScope.get(link.botProfile.id)
        });
      }
    }
    return [...rows.values()].sort((left, right) =>
      left.scopeName.localeCompare(right.scopeName) ||
      left.groupDisplayName.localeCompare(right.groupDisplayName) ||
      left.scopeId.localeCompare(right.scopeId)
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

function accountInventoryDisplayName(
  profileDisplayName: string | null | undefined,
  profileWid: string,
  accountWids: string[],
  contactNames: Map<string, string | undefined>
): string {
  const displayName = profileDisplayName?.trim();
  if (displayName && !isGroupChatWid(profileWid)) {
    return displayName;
  }
  return firstDisplayName(accountWids, contactNames) ?? '';
}

function isGroupChatWid(wid: string): boolean {
  return wid.toLowerCase().endsWith('@g.us');
}

function strongestAccessPlane(accessPlanes: AccessPlane[]): InventoryAccessPlane {
  if (accessPlanes.includes('bot_admin')) {
    return 'bot_admin';
  }
  if (accessPlanes.includes('group_admin')) {
    return 'group_admin';
  }
  if (accessPlanes.includes('group_member')) {
    return 'group_member';
  }
  return 'none';
}

function compareInventoryRows(left: KnownAccountInventoryRow, right: KnownAccountInventoryRow): number {
  return left.displayName.localeCompare(right.displayName) ||
    left.wid.localeCompare(right.wid) ||
    left.lid.localeCompare(right.lid);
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

/** Runs `work` over `items` with at most `limit` in flight; results keep the input order. */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
}
