import type { PluginAction } from './pluginActionTypes';

/**
 * Group-setting writes the group already has (12-01: every bot start sent ~12 identical setting writes, part of
 * what pushed WhatsApp's group-control cooldown at 01:43Z). The host keeps each group's WhatsApp metadata from its
 * syncs; when that says the setting already has the requested value, the write is skipped. A change someone makes in
 * WhatsApp reaches the metadata on the next sync, so a later write applies again. Old metadata (over a day) never
 * suppresses a write.
 */
export interface KnownGroupSettings {
  observedAt: Date;
  joinApprovalRequired?: boolean | undefined;
  isAnnounce?: boolean | undefined;
  isLocked?: boolean | undefined;
  memberAddMode?: string | undefined;
  memberLinkMode?: string | undefined;
  disappearingTimer?: number | undefined;
  name?: string | undefined;
  description?: string | undefined;
}

export const KNOWN_SETTINGS_MAX_AGE_MS = 24 * 3_600_000;

/** The metadata change a successful write makes, so the next identical write is skipped too. */
export function settingPatch(action: PluginAction): Partial<Omit<KnownGroupSettings, 'observedAt'>> | undefined {
  switch (action.type) {
    case 'group.setMembershipApprovalMode': return { joinApprovalRequired: action.enabled };
    case 'group.lockMessages': return { isAnnounce: true };
    case 'group.unlockMessages': return { isAnnounce: false };
    case 'group.lockInfo': return { isLocked: true };
    case 'group.unlockInfo': return { isLocked: false };
    case 'group.setAddMembersAdminsOnly': return { memberAddMode: action.enabled ? 'admin_add' : 'all_member_add' };
    case 'group.setInviteLinkAdminsOnly': return { memberLinkMode: action.enabled ? 'admin_link' : 'all_member_link' };
    case 'group.setDisappearingMessages': return { disappearingTimer: action.durationSeconds };
    case 'group.setSubject': return { name: action.subject.trim() };
    case 'group.setDescription': return { description: action.description };
    default: return undefined;
  }
}

export function settingAlreadyInEffect(action: PluginAction, known: KnownGroupSettings | undefined, now: Date): boolean {
  if (action.type === 'group.setDescription' && action.expectedDescriptionSha256 !== undefined) return false;
  const patch = settingPatch(action);
  if (!patch || !known || now.getTime() - known.observedAt.getTime() > KNOWN_SETTINGS_MAX_AGE_MS) return false;
  return Object.entries(patch).every(([key, value]) => known[key as keyof KnownGroupSettings] === value);
}

type Db = Pick<import('@prisma/client').PrismaClient, 'groupCommunityMetadata' | '$executeRaw'>;

/** Reads and updates the synced WhatsApp metadata of one bot's groups (GroupCommunityMetadata.rawJson). */
export function knownGroupSettingsStore(db: Db, runtimeBindingId: string) {
  return {
    async read(groupWid: string): Promise<KnownGroupSettings | undefined> {
      const row = await db.groupCommunityMetadata.findFirst({
        where: { group: { runtimeBindingId, chatId: groupWid } },
        select: { rawJson: true, observedAt: true }
      });
      const raw = row?.rawJson && typeof row.rawJson === 'object' && !Array.isArray(row.rawJson) ? row.rawJson as Record<string, unknown> : undefined;
      if (!row || !raw) return undefined;
      const bool = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
      return {
        observedAt: row.observedAt,
        joinApprovalRequired: bool(raw.joinApprovalRequired),
        isAnnounce: bool(raw.isAnnounce),
        isLocked: bool(raw.isLocked),
        memberAddMode: typeof raw.memberAddMode === 'string' ? raw.memberAddMode : undefined,
        memberLinkMode: typeof raw.memberLinkMode === 'string' ? raw.memberLinkMode : undefined,
        disappearingTimer: typeof raw.disappearingTimer === 'number' ? raw.disappearingTimer : undefined,
        name: typeof raw.name === 'string' ? raw.name : undefined,
        description: typeof raw.description === 'string' ? raw.description : undefined
      };
    },
    async record(groupWid: string, patch: Partial<Omit<KnownGroupSettings, 'observedAt'>>): Promise<void> {
      const value = JSON.stringify(patch);
      // Merge into the stored metadata; the next sync overwrites it with WhatsApp's own view.
      await db.$executeRaw`UPDATE "GroupCommunityMetadata" m SET "rawJson" = COALESCE(m."rawJson"::jsonb, '{}'::jsonb) || ${value}::jsonb
        FROM "GroupRegistry" g WHERE g.id = m."groupId" AND g."runtimeBindingId" = ${runtimeBindingId} AND g."chatId" = ${groupWid}`;
    }
  };
}
