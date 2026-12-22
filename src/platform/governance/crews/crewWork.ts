import { activeUnit, serving, chatPool, type AuthorityReader } from '../units/authority';
import { blockingRestriction } from '../../transport/accountRestrictions';
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { parseSerializedWhatsAppMessageId } from '../../../../packages/plugin-sdk/src/message-ids';
import type { PaceOutlookReader } from '../../transport/paceOutlook';
import { crewRoleOf, readCrews, type Crew, type CrewDocument } from './crewRegistry';

/**
 * Bot Profiles v2, two or more crew bots acting in one chat: which one does a piece of work (answers a command, handles
 * a message for a plugin). Work is always shared synergetically (USER 12-14: the only distribution; crew order and the
 * per-chat overrides are gone): the bot whose WhatsApp pace lets it start soonest (paceOutlook) goes first, equals are
 * spread evenly by a hash of the work, so every bot ranks the candidates the same way. Each waits its turn and a claim
 * row decides, so the work is done once even when two bots' views differ for a moment. Work bound to one bot (a quoted
 * conversation it owns) goes to that bot while it can take it.
 */

/** How long a bot waits for each bot ranked before it. */
export const CREW_CLAIM_STEP_MS = 4_000;
/** Bots whose pace lets them start within this of each other count as equally quick. */
const SYNERGETIC_BUCKET_MS = 2_000;
const CLAIM_RETENTION_MS = 24 * 60 * 60_000;
const CLEANUP_EVERY_MS = 10 * 60_000;
const CREWS_CACHE_MS = 30_000;

export function crewMembers(crew: Pick<Crew, 'employerBindingId' | 'workers'>): string[] {
  return [crew.employerBindingId, ...crew.workers.map((worker) => worker.bindingId)];
}

/** The same chat message seen by two bots: its chat and WhatsApp's own id for it (the same for every recipient). */
export function crewMessageWorkKey(kind: string, message: { id: string; chatId: string }): string {
  const parsed = parseSerializedWhatsAppMessageId(message.id);
  return `${kind}:${message.chatId}:${parsed?.stanzaId ?? message.id}`;
}

function rendezvous(workKey: string, bindingId: string): string {
  return createHash('sha256').update(`${workKey}\u0000${bindingId}`).digest('hex');
}

/**
 * The order the eligible bots try the work in (synergetic): bots the caller prefers first, then the soonest start (within
 * SYNERGETIC_BUCKET_MS counts as equal), then a hash of the work and the bot, the deterministic tie-break every bot
 * computes alike. A bot with no known start counts as starting now.
 */
export function rankCrewBots(input: {
  members: readonly string[];
  eligible: ReadonlySet<string>;
  workKey: string;
  /** When each bot could start (ms since epoch). */
  startAt?: ReadonlyMap<string, number> | undefined;
  /** Bots that go before the others (operational routes: their own profile serves the work and they can start soon). */
  preferred?: ReadonlySet<string> | undefined;
  now: number;
}): string[] {
  const eligible = input.members.filter((member) => input.eligible.has(member));
  const bucket = (bindingId: string) => {
    const start = input.startAt?.get(bindingId) ?? input.now;
    return Number.isFinite(start) ? Math.floor(Math.max(0, start - input.now) / SYNERGETIC_BUCKET_MS) : Number.POSITIVE_INFINITY;
  };
  const preferred = (bindingId: string) => Number(input.preferred?.has(bindingId) ?? false);
  return [...eligible].sort((left, right) => preferred(right) - preferred(left)
    || (bucket(left) - bucket(right) || 0)
    || rendezvous(input.workKey, left).localeCompare(rendezvous(input.workKey, right)));
}

type CrewWorkDb = AuthorityReader & Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'groupRegistry' | 'crewWorkClaim'>;

export interface CrewWorkInput {
  chatId: string;
  workKey: string;
  channelUnitId?: string | undefined;
  /** Only bots whose profile in the chat enables this plugin can do the work; omitted for core work. */
  pluginId?: string | undefined;
  /** The crew bot the work belongs to (it sent the message quoted), which takes it while it is eligible. */
  ownerBindingId?: string | undefined;
  /** The kind of pace the work spends. */
  paceClass?: Parameters<PaceOutlookReader>[1] | undefined;
}

/**
 * - `solo`: no other crew bot could do it (no crew, v1, or this bot alone): do it as before;
 * - `mine`: this bot claimed it;
 * - `theirs`: another crew bot does it (or claimed it first).
 */
export type CrewWorkDecision = 'solo' | 'mine' | 'theirs';

export class CrewWorkArbiter {
  private crews: { at: number; document: CrewDocument } | undefined;
  private lastCleanup = 0;

  constructor(
    private readonly db: CrewWorkDb,
    private readonly runtimeBindingId: string,
    private readonly deps: {
      paceOutlook?: PaceOutlookReader | undefined;
      now?: (() => number) | undefined;
      sleep?: ((ms: number) => Promise<void>) | undefined;
      stepMs?: number | undefined;
    } = {}
  ) {
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async crewDocument(): Promise<CrewDocument> {
    if (this.crews && this.now() - this.crews.at < CREWS_CACHE_MS) return this.crews.document;
    const document = await readCrews(this.db);
    this.crews = { at: this.now(), document };
    return document;
  }

  async decide(input: CrewWorkInput): Promise<CrewWorkDecision> {
    const [decision] = await this.decideMany({ chatId: input.chatId, channelUnitId: input.channelUnitId, paceClass: input.paceClass,
      items: [{ workKey: input.workKey, pluginId: input.pluginId, ownerBindingId: input.ownerBindingId }] });
    return decision!;
  }

  /** Several pieces of work of one chat at once (one message's plugins): one read of the crew's bots there. */
  async decideMany(input: {
    chatId: string;
    channelUnitId?: string | undefined;
    paceClass?: CrewWorkInput['paceClass'];
    items: ReadonlyArray<{ workKey: string; pluginId?: string | undefined; ownerBindingId?: string | undefined }>;
  }, afterWait?: { unitId: string; rank: number }): Promise<CrewWorkDecision[]> {
    const solo = input.items.map((): CrewWorkDecision => 'solo');
    if (!input.items.length) return solo;
    let pool = await chatPool(this.db, input.chatId);
    // Keep channel claims in the addressed unit. The original owner determines
    // chat coverage but its plugins cannot authorize or veto this command.
    const extraProfiles = new Map<string, { pluginInstances: { pluginId: string }[] }>();
    if (input.channelUnitId) {
      const decline = input.items.map((): CrewWorkDecision => 'theirs');
      if (!pool || !this.db.bot || !this.db.unitAuthority) return decline;
      const link = await this.db.unitAuthority.findFirst({ where: { unitId: input.channelUnitId,
        channels: { some: { chatId: input.chatId } } }, select: { unit: { select: { profiles: {
          where: { retired: false }, select: { profileId: true, profile: { select: {
            pluginInstances: { where: { enabled: true }, select: { pluginId: true } }
          } } }
        } } } } });
      if (!link) return decline;
      const extra = await serving({ bot: this.db.bot, unitAuthority: this.db.unitAuthority }, input.channelUnitId);
      if (!extra || !activeUnit(extra.owner)) return decline;
      const covered = new Set(pool.members.map(m => m.botId));
      pool = { ...extra, members: extra.members.filter(m => covered.has(m.botId)) };
      for (const p of link.unit.profiles) extraProfiles.set(p.profileId, p.profile);
    }
    if (afterWait && pool?.owner.unitId !== afterWait.unitId) return input.items.map(() => 'theirs');
    const role = pool ? undefined : crewRoleOf(await this.crewDocument(), this.runtimeBindingId);
    if (!role && !pool) return solo;
    const claimId = pool ? 'unit:' + pool.owner.unitId : role!.crew.id;
    const members = pool ? pool.members.flatMap(m => m.bindingId ?? []) : crewMembers(role!.crew);
    const preferred = new Set(pool?.members.flatMap(m => m.specialist && m.bindingId ? [m.bindingId] : []));
    const observed = await this.db.groupRegistry.findMany({
      where: {
        chatId: input.chatId,
        runtimeBindingId: { in: members },
        enrollmentStatus: 'ENROLLED',
        standsAside: false, whatsAppDeparture: null,
        binding: { desiredRunning: true, whatsAppSession: { state: 'READY' } },
        chatProfiles: { some: {} }
      },
      select: {
        runtimeBindingId: true,
        binding: { select: { whatsAppAccountId: true, account: { select: { restrictions: true, retiredAt: true } } } },
        capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, canSend: true } },
        chatProfiles: { select: { botProfileId: true, botProfile: { select: { pluginInstances: { where: { enabled: true }, select: { pluginId: true } } } } } }
      }
    });
    const acting = !pool ? observed : observed.filter(row => {
      const cap = row.capabilitySnapshots[0];
      const account = row.binding.account;
      const member = pool.members.find(m => m.bindingId === row.runtimeBindingId);
      const override = member && extraProfiles.get(member.profileId);
      row.chatProfiles = member && override ? [{ botProfileId: member.profileId, botProfile: override }]
        : row.chatProfiles.filter(p => p.botProfileId === member?.profileId);
      return row.chatProfiles.length && cap?.botIsMember && cap.canSend && !account.retiredAt && !blockingRestriction(account.restrictions, this.now());
    });
    if (!pool && (acting.length < 2 || !acting.some((row) => row.runtimeBindingId === this.runtimeBindingId))) {
      // Alone here (do it as before), or not acting here while another crew bot is.
      const theirs = acting.length > 0 && !acting.some((row) => row.runtimeBindingId === this.runtimeBindingId);
      return input.items.map((item) => theirs && acting.some((row) => enables(row, item.pluginId)) ? 'theirs' : 'solo');
    }
    const now = this.now();
    let startAt: Map<string, number> | undefined;
    if (this.deps.paceOutlook) {
      const outlook = this.deps.paceOutlook;
      startAt = new Map(await Promise.all(acting.map(async (row) => [row.runtimeBindingId,
        await outlook(row.binding.whatsAppAccountId, input.paceClass ?? 'groupMessage', 1, now)
          .then((answer) => answer.startAt, () => Number.POSITIVE_INFINITY)] as const)));
    }
    return Promise.all(input.items.map(async (item): Promise<CrewWorkDecision> => {
      const eligible = new Set(acting.filter((row) => enables(row, item.pluginId) && (!pool || Number.isFinite(startAt?.get(row.runtimeBindingId) ?? now))).map((row) => row.runtimeBindingId));
      if (!eligible.has(this.runtimeBindingId)) return pool || eligible.size ? 'theirs' : 'solo';
      if (!pool && eligible.size === 1) return 'solo';
      // A conversation a crew bot owns (a quoted reply of its own) stays with it while it can take it.
      if (item.ownerBindingId && eligible.has(item.ownerBindingId)) {
        return item.ownerBindingId === this.runtimeBindingId && await this.claim(claimId, item.workKey, 0) ? 'mine' : 'theirs';
      }
      const ranked = rankCrewBots({ members, eligible, workKey: item.workKey, preferred, startAt, now });
      const rank = ranked.indexOf(this.runtimeBindingId);
      if (pool && rank > 0 && !afterWait) {
        await (this.deps.sleep ?? defaultSleep)(rank * (this.deps.stepMs ?? CREW_CLAIM_STEP_MS));
        // Re-read membership, profile, plugin, restrictions and capabilities after waiting.
        const [decision] = await this.decideMany({ ...input, items: [item] }, { unitId: pool.owner.unitId, rank });
        return decision ?? 'theirs';
      }
      return await this.claim(claimId, item.workKey, afterWait?.rank ?? rank, !!afterWait) ? 'mine' : 'theirs';
    }));
  }

  /** Waits for the bots ranked before this one, then claims the work unless one of them already did. */
  private async claim(crewId: string, workKey: string, rank: number, waited = false): Promise<boolean> {
    if (!waited && rank > 0) await (this.deps.sleep ?? defaultSleep)(rank * (this.deps.stepMs ?? CREW_CLAIM_STEP_MS));
    const now = this.now();
    const created = await this.db.crewWorkClaim.createMany({
      data: [{ crewId, workKey, runtimeBindingId: this.runtimeBindingId, rank, claimedAt: new Date(now), expiresAt: new Date(now + CLAIM_RETENTION_MS) }],
      skipDuplicates: true
    });
    if (now - this.lastCleanup > CLEANUP_EVERY_MS) {
      this.lastCleanup = now;
      await this.db.crewWorkClaim.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }).catch(() => undefined);
    }
    return created.count === 1;
  }
}

function enables(row: { chatProfiles: Array<{ botProfile: { pluginInstances: Array<{ pluginId: string }> } }> }, pluginId: string | undefined): boolean {
  return !pluginId || row.chatProfiles.some((link) => link.botProfile.pluginInstances.some((instance) => instance.pluginId === pluginId));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
