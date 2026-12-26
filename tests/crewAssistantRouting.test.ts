import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nService } from '../src/platform/i18n';
import { logger } from '../src/platform/logging/logger';
import type { AssistantModel } from '../src/platform/nlAssistant';
import { CrewAddressingResolver } from '../src/platform/governance/crews/crewAddressing';
import { CREWS_SETTING_KEY } from '../src/platform/governance/crews/crewRegistry';
import { OperationalAssignments } from '../src/platform/governance/crews/operationalAssignments';
import { PluginEventDispatcher } from '../src/platform/pluginRuntime/runtime/pluginEventDispatcher';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';
import { MessageLedger } from '../src/platform/transport/messageLedger';
import { matchesWhatsAppMessageIdLookup, whatsAppMessageIdLookup } from '../src/platform/transport/messageIds';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';
import { createAssistantHooks } from '../.cache/official-plugin-tests/legacy-assistant/hooks';
import { assistantManifest } from '../.cache/official-plugin-tests/legacy-assistant/manifest';
import { OPERATOR_CONSOLE_ACTIONS } from '../src/platform/operatorConsole/actionDefinitions';
import { identityAddressResolution } from './identityAddressTestDouble';
import { runtimeContext } from './platform/plugins/official/testUtils';

/**
 * Diogo's incident (12-14), with synthetic messages: MAG (Magnélson) and GIZ (Giz.ela) serve one group as a crew. A
 * mention of either went to whichever bot won the synergetic work claim, and that bot's assistant only answered
 * mentions of itself, so the question was dropped. Two simulated bot runtimes share one in-memory database; each runs
 * the real crew addressing, operational work claim, plugin dispatcher and AI Assistant hooks (with a stub model).
 */
const chatId = '120363400000000001@g.us';
const pluginId = assistantManifest.pluginId;
type Bot = 'mag' | 'giz' | 'other';

const BOTS = {
  mag: { identityId: 'id-mag', wid: '351900000001@s.whatsapp.net', lid: '100000000000001@lid', account: 'acc-mag', name: 'Magnélson' },
  giz: { identityId: 'id-giz', wid: '351900000002@s.whatsapp.net', lid: '100000000000002@lid', account: 'acc-giz', name: 'Giz.ela' },
  // A bot of another crew (or no crew) that is also in the group.
  other: { identityId: 'id-other', wid: '351900000003@s.whatsapp.net', lid: '100000000000003@lid', account: 'acc-other', name: 'Other' }
} as const;
const PEOPLE: Record<string, string> = { '351911111111@s.whatsapp.net': 'id-diogo', '200000000000001@lid': 'id-diogo', '351922222222@s.whatsapp.net': 'id-ana' };

function identityOfWid(wid: string): string {
  for (const bot of Object.values(BOTS)) if (wid === bot.wid || wid === bot.lid) return bot.identityId;
  return PEOPLE[wid] ?? `id-unknown:${wid}`;
}

interface WorkRow { id: string; assignmentId: string; workKey: string; state: string; actorId: string | null; fence: number; revision: number | null;
  leaseUntil: Date | null; observedRevision: number | null; localReplayOnly: boolean; observedBindingId: string | null; expiresAt: Date | null }

function world(options: { inGroup?: Bot[]; online?: Partial<Record<Bot, boolean>>; canSend?: Partial<Record<Bot, boolean>> } = {}) {
  const inGroup = options.inGroup ?? ['mag', 'giz'];
  const online = { mag: true, giz: true, other: true, ...options.online };
  const canSend = { mag: true, giz: true, other: true, ...options.canSend };
  const assignment = { id: 'duty-1', targetKind: 'group', targetId: chatId, profileId: 'profile-walk', routeKind: 'crew', routeId: 'crew-1',
    revision: 3, active: true, createdAt: new Date(0), updatedAt: new Date(0) };
  const crews = { version: 1, crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op',
    // A crew written before 12-14: its crew-order setting is ignored.
    distribution: 'crewOrder', chatDistribution: { [chatId]: 'crewOrder' },
    workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }] }] };
  const work = new Map<string, WorkRow>();
  const sent: Array<{ bindingId: Bot; waMsgId: string }> = [];
  const groupRow = (bot: Bot) => ({
    id: `group-${bot}`, runtimeBindingId: bot, chatId, enrollmentStatus: 'ENROLLED', whatsAppDeparture: null, standsAside: false,
    managementMode: 'ASSIST', communityMetadata: null,
    binding: { whatsAppAccountId: BOTS[bot].account, desiredRunning: online[bot], whatsAppSession: { state: online[bot] ? 'READY' : 'DISCONNECTED' },
      account: { restrictions: [], identityId: BOTS[bot].identityId, wid: BOTS[bot].wid } },
    capabilitySnapshots: [{ botIsMember: true, botIsAdmin: false, canSend: canSend[bot], canApproveMembers: false }],
    coverage: [{ botProfileId: 'profile-walk', directlyAttached: true }]
  });
  const matchesClaim = (row: WorkRow, at: Date) => row.state === 'WAITING' || (row.state === 'LEASED' && Boolean(row.leaseUntil && row.leaseUntil < at));
  const db = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [assignment]),
    crewRoster: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => where.key === CREWS_SETTING_KEY ? { valueJson: crews } : null) },
    groupRegistry: {
      findMany: vi.fn(async ({ where }: { where: { chatId: string; runtimeBindingId?: { in: string[] } } }) => inGroup
        .filter((bot) => where.chatId === chatId && (!where.runtimeBindingId || where.runtimeBindingId.in.includes(bot))).map(groupRow)),
      findFirst: vi.fn(async ({ where }: { where: { id: string; runtimeBindingId: Bot; binding?: unknown } }) => {
        const bot = where.runtimeBindingId;
        if (!inGroup.includes(bot) || where.id !== `group-${bot}` || (where.binding && !online[bot])) return null;
        return groupRow(bot);
      })
    },
    unitAuthority: { findUnique: async () => ({ unitId: 'unit-walk', crewId: 'crew-1', defaultProfileId: 'profile-walk', specialists: [] }) },
    bot: { findMany: async () => ['mag', 'giz'].map(id => ({ id, account: { runtimeBinding: { id } } })) },
    unitChat: { findUnique: vi.fn(async () => ({ unitId: 'unit-walk' })) },
    dismantledChat: { findUnique: vi.fn(async () => null) },
    operationalAssignment: { findMany: vi.fn(async () => [assignment]) },
    operationalWork: {
      createMany: vi.fn(async ({ data }: { data: Array<{ assignmentId: string; workKey: string }> }) => {
        const key = `${data[0]!.assignmentId}:${data[0]!.workKey}`;
        if (work.has(key)) return { count: 0 };
        work.set(key, { id: `work-${work.size + 1}`, ...data[0]!, state: 'WAITING', actorId: null, fence: 0, revision: null, leaseUntil: null,
          observedRevision: null, localReplayOnly: false, observedBindingId: null, expiresAt: null });
        return { count: 1 };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const now = new Date();
        if (where.workKey) {
          const row = work.get(`${where.assignmentId as string}:${where.workKey as string}`);
          if (!row || !matchesClaim(row, now)) return { count: 0 };
          Object.assign(row, { state: 'LEASED', actorId: data.actorId, revision: data.revision, fence: row.fence + 1, leaseUntil: data.leaseUntil });
          return { count: 1 };
        }
        const row = [...work.values()].find((candidate) => candidate.id === where.id);
        if (!row || row.fence !== where.fence || row.actorId !== where.actorId) return { count: 0 };
        const allowed = typeof where.state === 'string' ? [where.state] : (where.state as { in: string[] }).in;
        if (!allowed.includes(row.state)) return { count: 0 };
        row.state = data.state as string;
        return { count: 1 };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { assignmentId_workKey: { assignmentId: string; workKey: string } } }) => {
        const row = work.get(`${where.assignmentId_workKey.assignmentId}:${where.assignmentId_workKey.workKey}`)!;
        return { id: row.id, fence: row.fence };
      })
    },
    waMessage: {
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: { in: string[] }; chatId: string; fromMe: boolean;
        OR: Array<{ waMsgId: { in?: string[] } }> } }) => {
        const ids = where.OR[0]?.waMsgId.in ?? [];
        return sent.filter((row) => where.runtimeBindingId.in.includes(row.bindingId) && where.chatId === chatId
          && matchesWhatsAppMessageIdLookup(row.waMsgId, { ids })).map((row) => ({ runtimeBindingId: row.bindingId }));
      })
    }
  };
  return { db, work, sent, online, inGroup };
}

type World = ReturnType<typeof world>;

function fakeModel(text: string): AssistantModel {
  return { decide: vi.fn(async () => ({ kind: 'final', text })) } as unknown as AssistantModel;
}

function runtime(w: World, bot: Bot, options: { startAt?: number | 'never'; allowed?: boolean; enabled?: boolean; profileEnables?: boolean } = {}) {
  const model = fakeModel(`answer from ${bot}`);
  const explainPermission = vi.fn().mockResolvedValue(options.allowed === false
    ? { allowed: false, reasons: ['Not allowed to perform assistant.allowed.'] }
    : { allowed: true, reasons: ['Allowed to perform assistant.allowed.'] });
  const config = { enabled: options.enabled ?? true, acknowledgement: { enabled: false } };
  const context = {
    ...runtimeContext({ pluginId, manifest: assistantManifest, config }),
    catalog: { listManifests: () => [assistantManifest], enabledFor: vi.fn().mockResolvedValue(true), configFor: vi.fn().mockResolvedValue(config) },
    botCapabilitiesFor: vi.fn().mockResolvedValue({ botIsMember: true, botIsAdmin: false, botIsSuperAdmin: false, canSend: true,
      canChangeInfo: false, canAddMembers: false, canRemoveMembers: false, canApproveMembers: false, canPromote: false, canDemote: false,
      canDeleteMessages: false, canPin: false }),
    explainPermission
  };
  const hooks = createAssistantHooks(context as never, { model });
  const onMessage = vi.fn(hooks.onMessage!);
  const plugin: BotPlugin = { manifest: assistantManifest, registerHooks: () => ({ ...hooks, onMessage }) } as BotPlugin;
  const executed: Array<{ type: string; action?: string; text?: string; metadataJson?: Record<string, unknown> }> = [];
  const audit = { record: vi.fn(async (_entry: { action: string; metadataJson?: Record<string, unknown> }) => undefined) };
  const outlook = vi.fn(async (accountId: string, _kind: string, _count: number, now: number) => {
    if (accountId !== BOTS[bot].account) {
      const peer = (Object.keys(BOTS) as Bot[]).find((key) => BOTS[key].account === accountId)!;
      const peerStart = peerStarts.get(w)?.get(peer);
      if (peerStart === 'never') throw new Error('no pace');
      return { startAt: now + (peerStart ?? 0), doneAt: 0, queued: 0 };
    }
    if (options.startAt === 'never') throw new Error('no pace');
    return { startAt: now + (options.startAt ?? 0), doneAt: 0, queued: 0 };
  });
  let starts = peerStarts.get(w);
  if (!starts) peerStarts.set(w, starts = new Map());
  starts.set(bot, options.startAt ?? 0);
  const assignments = new OperationalAssignments(w.db as unknown as PrismaClient, bot, outlook);
  const enabled = options.profileEnables ?? true;
  const manager = {
    isEnabled: vi.fn(async () => enabled),
    resolveConfig: vi.fn(async () => ({ config, sources: [] })),
    resolveDispatchConfigs: vi.fn(async ({ pluginIds, profileIds }: { pluginIds: string[]; profileIds: string[] }) => new Map(profileIds.map((unitId) =>
      [unitId, new Map(enabled ? pluginIds.map((id) => [id, { kind: 'enabled', pluginId: id, unitId, config, sources: [] }]) : [])])))
  };
  const dispatcher = new PluginEventDispatcher({
    plugins: [plugin], config: {} as never, pluginManager: manager as never, scopeSettings: manager as never,
    actionExecutor: { executeMany: vi.fn(async (input: { actions: typeof executed }) => {
      executed.push(...input.actions);
      for (const action of input.actions) if (action.type === 'audit.record') await audit.record(action as never);
      return input.actions.map(() => ({ status: 'ok' }));
    }) } as never,
    scopeResolver: { resolveGroupScopes: vi.fn(async () => []) } as never,
    logger, audit, queue: { add: vi.fn() } as never, i18n: new I18nService(),
    resolveIdentityAddress: async (wid: string) => ({ ...identityAddressResolution(wid), identityId: identityOfWid(wid) }),
    getCurrentBotWid: vi.fn().mockResolvedValue(BOTS[bot].wid),
    getAuthoritativeGroupParticipantSnapshot: vi.fn(),
    assignments
  } as never);
  const addressing = new CrewAddressingResolver(w.db as never, bot, {
    selfIdentityId: () => BOTS[bot].identityId,
    resolveIdentityId: async (wid) => identityOfWid(wid),
    quotedSender: (input) => new MessageLedger(w.db as unknown as PrismaClient, BOTS[bot].account, bot).knownBotMessageSender(input)
  });
  /** What the account runtime does with a group message (main.ts): settle the crew addressing, then dispatch. */
  const receive = async (message: NormalizedMessage) => {
    const crew = await addressing.resolveMessage(message);
    await dispatcher.dispatchMessage({ message, actorWid: message.authorWid, isCommandLike: message.body.startsWith('/'),
      mentionsBot: crew.mentionsBot, isQuoteReplyToBot: crew.isQuoteReplyToBot, crewAddressing: crew,
      botIdentityId: BOTS[bot].identityId, receivedAt: new Date() });
  };
  const replies = () => executed.filter((action) => action.type === 'message.sendText');
  const routed = () => audit.record.mock.calls.map(([entry]) => entry).filter((entry) => entry.action.startsWith('plugin.crew_request'));
  const outcomes = () => audit.record.mock.calls.map(([entry]) => entry).filter((entry) => entry.action === 'assistant.crew_request')
    .map((entry) => entry.metadataJson?.outcome);
  return { bot, model, onMessage, receive, replies, routed, outcomes, assignments, addressing, audit, explainPermission };
}
const peerStarts = new WeakMap<World, Map<Bot, number | 'never'>>();

let sequence = 0;
function groupMessage(input: { mentions?: string[]; body?: string; quote?: string; author?: string }): NormalizedMessage {
  sequence += 1;
  const author = input.author ?? '200000000000001@lid';
  return {
    id: `false_${chatId}_3EB0CREW${sequence}_${author}`, chatId, authorWid: author, senderWid: author, fromMe: false,
    timestamp: new Date(), type: 'chat', body: input.body ?? `${(input.mentions ?? []).map((wid) => `@${wid.split('@')[0]}`).join(' ')} quando é a próxima saída?`,
    hasMedia: false, links: [], context: 'group',
    mentions: (input.mentions ?? []).map((wid) => ({ wid, token: `@${wid.split('@')[0]}` })),
    ...(input.quote ? { replyTo: { messageId: input.quote } } : {})
  } as NormalizedMessage;
}

async function deliver(runtimes: Array<ReturnType<typeof runtime>>, message: NormalizedMessage) {
  const done = Promise.all(runtimes.map((one) => one.receive(message)));
  await vi.advanceTimersByTimeAsync(30_000);
  await done;
}

const invocations = (...runtimes: Array<ReturnType<typeof runtime>>) =>
  runtimes.reduce((count, one) => count + (one.model.decide as ReturnType<typeof vi.fn>).mock.calls.length, 0);
const replies = (...runtimes: Array<ReturnType<typeof runtime>>) => runtimes.flatMap((one) => one.replies());

describe('crew assistant routing: a mention of any crew bot is a request to the crew (12-14)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['Magnélson is mentioned and Giz.ela wins the assignment', 'mag', 'giz'],
    ['Giz.ela is mentioned and Magnélson wins the assignment', 'giz', 'mag']
  ] as const)('%s: exactly one assistant invocation and one reply', async (_name, mentioned, winner) => {
    const w = world();
    const loser = winner === 'mag' ? 'giz' : 'mag';
    const win = runtime(w, winner, { startAt: 0 });
    const lose = runtime(w, loser, { startAt: 60_000 });
    await deliver([win, lose], groupMessage({ mentions: [BOTS[mentioned].wid] }));
    expect(invocations(win, lose)).toBe(1);
    expect(win.replies()).toEqual([expect.objectContaining({ text: `answer from ${winner}`, chatId })]);
    expect(lose.replies()).toEqual([]);
    // The winner was not mentioned itself, yet it answered: it saw a crew mention.
    expect(win.onMessage).toHaveBeenCalledWith(expect.objectContaining({ mentionsBot: false, mentionsCrew: true,
      crewMentionIdentityIds: [BOTS[mentioned].identityId] }));
    expect(win.routed()).toContainEqual(expect.objectContaining({ action: 'plugin.crew_request.routed',
      metadataJson: expect.objectContaining({ decision: 'acquired', direct: false, mentionedBindingIds: [mentioned] }) }));
    expect(lose.routed()).toContainEqual(expect.objectContaining({ metadataJson: expect.objectContaining({ decision: 'handled_elsewhere' }) }));
    expect(win.outcomes()).toEqual(['answered']);
    // Diagnostics never carry the question.
    expect(JSON.stringify([...win.audit.record.mock.calls, ...lose.audit.record.mock.calls])).not.toContain('próxima saída');
  });

  it('answers once when both bots are mentioned together', async () => {
    const w = world();
    const mag = runtime(w, 'mag');
    const giz = runtime(w, 'giz');
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.mag.wid, BOTS.giz.lid] }));
    expect(invocations(mag, giz)).toBe(1);
    expect(replies(mag, giz)).toHaveLength(1);
  });

  it('answers once for duplicate deliveries and for either arrival order', async () => {
    const w = world();
    const mag = runtime(w, 'mag', { startAt: 60_000 });
    const giz = runtime(w, 'giz');
    const message = groupMessage({ mentions: [BOTS.mag.wid] });
    await deliver([mag], message);
    await deliver([giz], message);
    await deliver([giz, mag], message);
    await deliver([mag], { ...message });
    expect(invocations(mag, giz)).toBe(1);
    expect(replies(mag, giz)).toHaveLength(1);
  });

  it('answers once when both bots claim at the same moment', async () => {
    const w = world();
    const mag = runtime(w, 'mag');
    const giz = runtime(w, 'giz');
    for (let index = 0; index < 6; index += 1) {
      await deliver([mag, giz], groupMessage({ mentions: [index % 2 ? BOTS.mag.wid : BOTS.giz.wid] }));
    }
    expect(invocations(mag, giz)).toBe(6);
    expect(replies(mag, giz)).toHaveLength(6);
  });

  it('lets another crew bot answer when the mentioned bot is offline', async () => {
    const w = world({ online: { mag: false } });
    const giz = runtime(w, 'giz');
    await deliver([giz], groupMessage({ mentions: [BOTS.mag.wid] }));
    expect(giz.replies()).toEqual([expect.objectContaining({ text: 'answer from giz' })]);
  });

  it('lets the other bot answer when one has no WhatsApp capacity', async () => {
    const w = world();
    const mag = runtime(w, 'mag', { startAt: 'never' });
    const giz = runtime(w, 'giz');
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.mag.wid] }));
    expect(giz.replies()).toHaveLength(1);
    expect(mag.replies()).toHaveLength(0);
    expect(mag.routed()).toContainEqual(expect.objectContaining({ metadataJson: expect.objectContaining({ decision: 'out_of_pace' }) }));
  });

  it('records the reason, and no success, when no crew bot can answer', async () => {
    const w = world({ canSend: { mag: false, giz: false } });
    const mag = runtime(w, 'mag');
    const giz = runtime(w, 'giz');
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.giz.wid] }));
    expect(invocations(mag, giz)).toBe(0);
    const decisions = [...mag.routed(), ...giz.routed()].map((entry) => entry.metadataJson?.decision);
    expect(decisions).toEqual(['no_eligible_responder', 'no_eligible_responder']);
    expect([...mag.outcomes(), ...giz.outcomes()]).toEqual([]);
  });

  it('resolves phone-number and LID mentions of the same bot alike', async () => {
    for (const wid of [BOTS.mag.wid, BOTS.mag.lid]) {
      const w = world();
      const giz = runtime(w, 'giz');
      expect(await giz.addressing.resolveMessage(groupMessage({ mentions: [wid] }))).toEqual(expect.objectContaining({
        mentionsBot: false, mentionsCrew: true, crewMentionIdentityIds: ['id-mag'], mentionedBindingIds: ['mag'] }));
    }
  });

  it('never invokes the assistant for people, other crews or ordinary conversation', async () => {
    const w = world({ inGroup: ['mag', 'giz', 'other'] });
    const mag = runtime(w, 'mag');
    const giz = runtime(w, 'giz');
    await deliver([mag, giz], groupMessage({ mentions: ['351922222222@s.whatsapp.net'] }));
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.other.wid] }));
    await deliver([mag, giz], groupMessage({ body: 'Bom dia a todos, até sábado!' }));
    expect(invocations(mag, giz)).toBe(0);
    expect([...mag.routed(), ...giz.routed()]).toEqual([]);
    expect([...mag.outcomes(), ...giz.outcomes()]).toEqual([]);
  });

  it('keeps a quoted assistant conversation with the bot that owns it, even when the other bot is quicker', async () => {
    const w = world();
    w.sent.push({ bindingId: 'mag', waMsgId: 'true_mag_answer_1' });
    const mag = runtime(w, 'mag', { startAt: 60_000 });
    const giz = runtime(w, 'giz');
    await deliver([mag, giz], groupMessage({ quote: 'true_mag_answer_1', body: 'e a seguinte?' }));
    expect(giz.onMessage).not.toHaveBeenCalled();
    expect(mag.onMessage).toHaveBeenCalledWith(expect.objectContaining({ isQuoteReplyToBot: true }));
    // A quote that also mentions the crew is the owner's to answer too.
    await deliver([mag, giz], groupMessage({ quote: 'true_mag_answer_1', mentions: [BOTS.giz.wid] }));
    expect(giz.onMessage).not.toHaveBeenCalled();
    expect(mag.replies()).toEqual([expect.objectContaining({ text: 'answer from mag' })]);
    expect(giz.routed()).toContainEqual(expect.objectContaining({ metadataJson: expect.objectContaining({ decision: 'owner_elsewhere',
      quotedBotBindingId: 'mag' }) }));
  });

  it('answers a mention that quotes an offline bot through another crew bot', async () => {
    const w = world({ online: { mag: false } });
    w.sent.push({ bindingId: 'mag', waMsgId: 'true_mag_answer_2' });
    const giz = runtime(w, 'giz');
    await deliver([giz], groupMessage({ quote: 'true_mag_answer_2', mentions: [BOTS.mag.wid] }));
    expect(giz.replies()).toHaveLength(1);
  });

  it('keeps the access policy: an unauthorized caller is declined, once, and recorded', async () => {
    const w = world();
    const mag = runtime(w, 'mag', { allowed: false });
    const giz = runtime(w, 'giz', { allowed: false, startAt: 60_000 });
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.giz.wid] }));
    expect(invocations(mag, giz)).toBe(0);
    expect(replies(mag, giz)).toEqual([]);
    expect([...mag.outcomes(), ...giz.outcomes()]).toEqual(['declined_access']);
    expect([...mag.routed(), ...giz.routed()].map((entry) => entry.action)).not.toContain('plugin.crew_request.unhandled');
  });

  it('keeps disabled assistants and profiles without the plugin silent', async () => {
    const w = world();
    const mag = runtime(w, 'mag', { enabled: false });
    const giz = runtime(w, 'giz', { enabled: false, startAt: 60_000 });
    await deliver([mag, giz], groupMessage({ mentions: [BOTS.mag.wid] }));
    expect(invocations(mag, giz)).toBe(0);
    expect([...mag.outcomes(), ...giz.outcomes()]).toEqual(['disabled']);
    const w2 = world();
    const off = [runtime(w2, 'mag', { profileEnables: false }), runtime(w2, 'giz', { profileEnables: false })];
    await deliver(off, groupMessage({ mentions: [BOTS.mag.wid] }));
    expect(off.flatMap((one) => one.onMessage.mock.calls)).toEqual([]);
  });

  it('flags a crew request the plugin that took it dropped as a routing failure', async () => {
    const w = world();
    const mag = runtime(w, 'mag');
    // The pre-12-14 failure: a responder that only answers mentions of itself.
    mag.onMessage.mockImplementation(async (event) => event.mentionsBot ? [{ type: 'message.sendText', chatId, text: 'x' }] : undefined);
    await deliver([mag], groupMessage({ mentions: [BOTS.giz.wid] }));
    expect(mag.routed()).toContainEqual(expect.objectContaining({ action: 'plugin.crew_request.unhandled',
      metadataJson: expect.objectContaining({ decision: 'unhandled', mentionedBindingIds: ['giz'] }) }));
  });

  it('shares commands synergetically: the quicker crew bot runs it once', async () => {
    const w = world();
    const mag = runtime(w, 'mag', { startAt: 60_000 });
    const giz = runtime(w, 'giz');
    const ran: string[] = [];
    const done = Promise.all([mag, giz].map((one) => one.assignments.command(chatId, undefined, 'command:help', async () => { ran.push(one.bot); })));
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    expect(ran).toEqual(['giz']);
  });
});

describe('crew addressing resolver', () => {
  it('includes crew bots that are offline and leaves out bots of other crews', async () => {
    const w = world({ inGroup: ['mag', 'giz', 'other'], online: { giz: false } });
    const resolver = new CrewAddressingResolver(w.db as never, 'mag', { selfIdentityId: () => 'id-mag',
      resolveIdentityId: async (wid) => identityOfWid(wid), quotedSender: async () => undefined });
    expect((await resolver.crewBots(chatId)).map((bot) => bot.bindingId)).toEqual(['mag', 'giz']);
    expect(await resolver.resolveMessage(groupMessage({ mentions: [BOTS.other.lid, BOTS.mag.lid] }))).toEqual(expect.objectContaining({
      mentionsBot: true, mentionsCrew: true, crewMentionIdentityIds: ['id-mag'], mentionedBindingIds: ['mag'] }));
  });

  it('excludes a bot outside the serving unit', async () => {
    const w = world({ inGroup: ['other', 'mag'] });
    const resolver = new CrewAddressingResolver(w.db as never, 'other', { selfIdentityId: () => 'id-other',
      resolveIdentityId: async (wid) => identityOfWid(wid), quotedSender: async () => undefined });
    expect(await resolver.resolveMessage(groupMessage({ mentions: [BOTS.mag.wid] }))).toEqual(expect.objectContaining({ mentionsCrew: false }));
    expect(await resolver.resolveMessage(groupMessage({ mentions: [BOTS.other.wid] }))).toEqual(expect.objectContaining({ mentionsBot: false, mentionsCrew: false }));
  });

  it('does not query anything for a message without mentions or quotes', async () => {
    const w = world();
    const resolver = new CrewAddressingResolver(w.db as never, 'mag', { selfIdentityId: () => 'id-mag',
      resolveIdentityId: async (wid) => identityOfWid(wid), quotedSender: async () => undefined });
    await resolver.resolveMessage(groupMessage({ body: 'olá' }));
    expect(w.db.groupRegistry.findMany).not.toHaveBeenCalled();
  });
});

describe('message ledger: the crew bot that sent a quoted message', () => {
  it('finds the sender among the crew and prefers this runtime', async () => {
    const rows = [{ runtimeBindingId: 'giz' }, { runtimeBindingId: 'mag' }];
    const db = { waMessage: { findMany: vi.fn(async () => rows) } };
    expect(await new MessageLedger(db as never, 'acc-mag', 'mag').knownBotMessageSender({ waMsgId: 'x', chatId, bindingIds: ['mag', 'giz'] })).toBe('mag');
    expect(await new MessageLedger(db as never, 'acc-3', 'third').knownBotMessageSender({ waMsgId: 'x', chatId, bindingIds: ['mag', 'giz'] })).toBe('giz');
    expect(await new MessageLedger(db as never, 'acc-3', 'third').knownBotMessageSender({ waMsgId: '', chatId, bindingIds: ['mag'] })).toBeUndefined();
    expect(whatsAppMessageIdLookup('x').ids).toEqual(['x']);
  });
});

describe('the console no longer configures distribution', () => {
  it('has no distribution action', () => {
    expect(OPERATOR_CONSOLE_ACTIONS.map((action) => action.id)).not.toContain('crew.distribution.set');
    expect(JSON.stringify(OPERATOR_CONSOLE_ACTIONS)).not.toMatch(/crewOrder|Crew order/);
  });

  it('the AI Assistant opts in to crew mentions', () => {
    expect(assistantManifest.crewMentions).toBe(true);
  });
});
