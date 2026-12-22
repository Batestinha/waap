import { EnrollmentStatus, KnownAccessSourceKind, UnitKind, type PrismaClient } from '@prisma/client';
import type { UnitResolver } from './unitResolver';

type ContextDb = Pick<PrismaClient, 'identityAccessRecord' | 'unitChat' | 'unit' | 'botProfile' | 'privateChatProfile' | 'privateContextChoice' | 'groupRegistry'> & Partial<Pick<PrismaClient, 'bot'>>;

/** Where a private context comes from: a group the person is in, a community they belong to, or the person alone. */
export type PrivateContextSource = 'GROUP' | 'COMMUNITY' | 'PRIVATE';

/**
 * One Bot Profile a bot uses with a person in their private chat (Bot Profiles v2). A person holds one context for
 * each ungoverned group they are in, every profile of each community they belong to, and each private-only profile.
 */
export interface PrivateContext {
  /** Stable while the context exists: what a remembered choice refers to. */
  key: string;
  source: PrivateContextSource;
  /** The unit whose data the context uses; `direct:person:<identityId>` for a private-only profile. */
  unitId: string;
  botProfileId: string;
  /** Readable: the group, "community · profile", or the profile's name. */
  label: string;
}

export interface PrivateContextChoiceInput {
  identityId: string;
  /** The plugin the choice is for; omitted for commands and the assistant. */
  pluginId?: string | undefined;
  context: PrivateContext;
}

/** How long a person's answer to "which one?" is remembered after their last use of it. */
export const PRIVATE_CONTEXT_CHOICE_TTL_MS = 30 * 60_000;
const CONTEXT_CACHE_MS = 60_000;

/** The data unit of a person's private-only contexts; `direct:person:` keeps it apart from plugins' own `direct:` ids. */
export function directUnitId(identityId: string): string {
  return `direct:person:${identityId}`;
}

/** Resolve the selected bot’s private contexts from memberships and profile choices. */
export class PrivateContextResolver {
  private readonly cache = new Map<string, { at: number; version: string; contexts: PrivateContext[] }>();

  constructor(
    private readonly db: ContextDb,
    private readonly runtimeBindingId: string,
    private readonly units: UnitResolver,
    private readonly now: () => number = Date.now,
    /**
     * The crew bot this bot recently wrote to the person for (a crew hand-off of private messages), if any: its
     * contexts with the person are this bot's too, so a reply to the handed-off message finds its plugin.
     */
    private readonly handOffFrom?: ((identityId: string) => Promise<string | null>) | undefined
  ) {}

  /** Forget cached contexts (after a membership sync, a profile change or a Governor layout change). */
  invalidate(identityId?: string | undefined): void {
    if (identityId) this.cache.delete(identityId);
    else this.cache.clear();
  }

  async contextsFor(identityId: string): Promise<PrivateContext[]> {

    // The console lives in another process. A changed assignment invalidates private access immediately.
    const owner = await this.db.bot?.findFirst({ where: { account: { runtimeBinding: { id: this.runtimeBindingId } } },
      select: { id: true, revision: true } });
    const version = owner ? owner.id + '/' + owner.revision : '';
    const cached = this.cache.get(identityId);
    if (cached && cached.version === version && this.now() - cached.at < CONTEXT_CACHE_MS) return cached.contexts;
    const contexts = await this.compute(identityId);
    this.cache.set(identityId, { at: this.now(), version, contexts });
    return contexts;
  }

  private async compute(identityId: string): Promise<PrivateContext[]> {
    const own = await this.computeFor(this.runtimeBindingId, identityId);
    if (own === null) return [];
    const employer = await this.handOffFrom?.(identityId).catch(() => null);
    const handedOff = employer && employer !== this.runtimeBindingId ? await this.computeFor(employer, identityId) ?? [] : [];
    const merged = [...new Map([...own, ...handedOff].map((context) => [context.key, context])).values()];
    return merged.sort((left, right) => sourceOrder(left.source) - sourceOrder(right.source) || left.label.localeCompare(right.label));
  }

  /** One bot's contexts with the person; null when that bot doesn't act in their private chat. */
  private async computeFor(runtimeBindingId: string, identityId: string): Promise<PrivateContext[] | null> {
    const privateRows = await this.db.privateChatProfile.findMany({
      where: { runtimeBindingId, identityId },
      select: { botProfileId: true, botProfile: { select: { ownership: { select: { unit: {
        select: { id: true, name: true, ownerIdentityId: true, authority: { select: { state: true } } }
      } } } } } },
      orderBy: { createdAt: 'asc' }
    });
    // A "doesn't act" row excludes everything else: this bot stays out of the person's private chat.
    if (privateRows.some((row) => row.botProfileId === null)) return null;

    const memberships = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId, identityId, active: true,
        sourceKind: { in: [KnownAccessSourceKind.MANAGED_GROUP_MEMBER, KnownAccessSourceKind.MANAGED_GROUP_ADMIN] },
        group: { is: { runtimeBindingId, enrollmentStatus: EnrollmentStatus.ENROLLED } }
      },
      select: { group: { select: { chatId: true, displayName: true } } }
    });
    const memberChats = new Map(memberships.flatMap((row) => row.group ? [[row.group.chatId, row.group.displayName] as const] : []));
    const acting = await this.units.actingChats(runtimeBindingId);
    const unitIds = [...new Set(acting.filter((chat) => memberChats.has(chat.chatId) && chat.unitId).map((chat) => chat.unitId!))];
    const units = unitIds.length
      ? await this.db.unit.findMany({ where: { id: { in: unitIds } }, select: { id: true, kind: true, name: true } })
      : [];
    const unitById = new Map(units.map((unit) => [unit.id, unit]));

    const found: Array<Omit<PrivateContext, 'label'> & { groupName?: string | undefined; unitName?: string | undefined }> = [];
    for (const chat of acting) {
      if (!chat.unitId || !memberChats.has(chat.chatId)) continue;
      const unit = unitById.get(chat.unitId);
      if (!unit) continue;
      if (unit.kind === UnitKind.COMMUNITY) {
        // Every profile this bot uses in the community passes on to each of its members.
        for (const communityChat of acting.filter((candidate) => candidate.unitId === unit.id)) {
          found.push({ key: `COMMUNITY:${unit.id}:${communityChat.botProfileId}`, source: 'COMMUNITY', unitId: unit.id,
            botProfileId: communityChat.botProfileId, unitName: unit.name });
        }
      } else {
        found.push({ key: `GROUP:${unit.id}:${chat.botProfileId}`, source: 'GROUP', unitId: unit.id,
          botProfileId: chat.botProfileId, groupName: memberChats.get(chat.chatId) ?? unit.name });
      }
    }
    for (const row of privateRows) {
      if (!row.botProfileId) continue;
      const owned = row.botProfile?.ownership?.unit;
      if (owned && (owned.ownerIdentityId !== identityId || owned.authority?.state !== 'ACTIVE')) continue;
      found.push({ key: `PRIVATE:${row.botProfileId}`, source: 'PRIVATE', unitId: owned?.id ?? directUnitId(identityId),
        ...(owned && { unitName: owned.name }), botProfileId: row.botProfileId });
    }

    const unique = [...new Map(found.map((context) => [context.key, context])).values()];
    const profileIds = [...new Set(unique.map((context) => context.botProfileId))];
    const profiles = profileIds.length
      ? await this.db.botProfile.findMany({ where: { id: { in: profileIds } }, select: { id: true, name: true } })
      : [];
    const profileName = new Map(profiles.map((profile) => [profile.id, profile.name]));
    return unique.map(({ groupName, unitName, ...context }) => ({
      ...context,
      label: context.source === 'GROUP'
        ? groupName || unitName || context.unitId
        : context.source === 'COMMUNITY'
          ? `${unitName ?? context.unitId} · ${profileName.get(context.botProfileId) ?? context.botProfileId}`
          : unitName ?? profileName.get(context.botProfileId) ?? context.botProfileId
    }));
  }

  /** The person's remembered answer for a plugin (or for commands), while its context still exists. */
  async rememberedChoice(identityId: string, pluginId: string | undefined, contexts: readonly PrivateContext[]): Promise<PrivateContext | undefined> {
    const row = await this.db.privateContextChoice.findUnique({
      where: { runtimeBindingId_identityId_pluginId: { runtimeBindingId: this.runtimeBindingId, identityId, pluginId: pluginId ?? '' } },
      select: { unitId: true, botProfileId: true, expiresAt: true }
    });
    if (!row || row.expiresAt.getTime() <= this.now()) return undefined;
    const chosen = contexts.find((context) => context.botProfileId === row.botProfileId
      && (row.unitId ? context.unitId === row.unitId : context.source === 'PRIVATE'));
    if (!chosen) {
      // The context is gone (the person left the group, the profile changed): forget the answer.
      await this.db.privateContextChoice.deleteMany({ where: { runtimeBindingId: this.runtimeBindingId, identityId, pluginId: pluginId ?? '' } });
      return undefined;
    }
    // Each use keeps the answer for another quiet period.
    await this.db.privateContextChoice.updateMany({
      where: { runtimeBindingId: this.runtimeBindingId, identityId, pluginId: pluginId ?? '' },
      data: { expiresAt: new Date(this.now() + PRIVATE_CONTEXT_CHOICE_TTL_MS) }
    });
    return chosen;
  }

  /** Remember the person's answer to "which one?". Only a person's own answer is stored. */
  async remember(input: PrivateContextChoiceInput): Promise<void> {
    const unitId = input.context.source === 'PRIVATE' && input.context.unitId === directUnitId(input.identityId) ? null : input.context.unitId;
    const data = { unitId, botProfileId: input.context.botProfileId, chosenAt: new Date(this.now()),
      expiresAt: new Date(this.now() + PRIVATE_CONTEXT_CHOICE_TTL_MS) };
    await this.db.privateContextChoice.upsert({
      where: { runtimeBindingId_identityId_pluginId: { runtimeBindingId: this.runtimeBindingId, identityId: input.identityId, pluginId: input.pluginId ?? '' } },
      create: { runtimeBindingId: this.runtimeBindingId, identityId: input.identityId, pluginId: input.pluginId ?? '', ...data },
      update: data
    });
  }
}

function sourceOrder(source: PrivateContextSource): number {
  return source === 'COMMUNITY' ? 0 : source === 'GROUP' ? 1 : 2;
}

/** What to do with a private message for one plugin, given the contexts whose profile enables it. */
export type PrivateContextDecision =
  | { kind: 'none' }
  | { kind: 'one'; context: PrivateContext }
  | { kind: 'ask'; contexts: PrivateContext[] };

/**
 * The order the plan settles a private message by: a plugin's own claim (handled before this), then a single
 * enabling context, then the person's remembered answer, else ask once.
 */
export async function decidePrivateContext(input: {
  resolver: Pick<PrivateContextResolver, 'rememberedChoice'>;
  identityId: string;
  pluginId?: string | undefined;
  enabling: readonly PrivateContext[];
}): Promise<PrivateContextDecision> {
  if (input.enabling.length === 0) return { kind: 'none' };
  if (input.enabling.length === 1) return { kind: 'one', context: input.enabling[0]! };
  const remembered = await input.resolver.rememberedChoice(input.identityId, input.pluginId, input.enabling);
  return remembered ? { kind: 'one', context: remembered } : { kind: 'ask', contexts: [...input.enabling] };
}
