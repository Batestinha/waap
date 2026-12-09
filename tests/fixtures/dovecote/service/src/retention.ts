import {
  ACTIVE_EVENTS,
  capture,
  effectiveRule,
  parseAmount,
  parseDate,
  type CarrierRuleBody,
  type CarrierRule,
  type IncomingSettings,
  type QualifyingEvent,
  type RetentionTarget
} from '../../protocol/src';
import type { StateStore, StoredProfile } from './store';

/**
 * Keeping prepaid numbers alive. Nothing here knows a carrier: every number of days, event and
 * pattern comes from the profile's carrier rule (data the operator edits) and its overrides.
 */

const DAY = 24 * 60 * 60_000;
/** After a failed try, the next one waits this long. */
export const RETRY_AFTER_MS = DAY;
/** A warning of one kind is raised at most this often per profile. */
const WARN_EVERY_MS = DAY;

export interface EffectiveRule {
  rule: CarrierRuleBody;
  origin: 'seed' | 'edited' | 'override';
}

export function ruleFor(profile: StoredProfile, carrier: CarrierRule | undefined): EffectiveRule | null {
  if (!carrier) return null;
  const overridden = Object.values(profile.overrides).some((v) => v !== undefined);
  try {
    return { rule: effectiveRule(carrier.rule, profile.overrides), origin: overridden ? 'override' : carrier.origin };
  } catch {
    // Overrides that no longer fit the carrier's rule: the carrier's rule alone, until someone fixes them.
    return { rule: carrier.rule, origin: carrier.origin };
  }
}

export interface Schedule {
  state: 'ok' | 'due' | 'failed' | 'unproven' | 'not-configured';
  dueAt: Date | null;
  windowEndsAt: Date | null;
  nextVisitAt: Date | null;
  topUpDueAt: Date | null;
}

export function schedule(profile: StoredProfile, effective: EffectiveRule | null, now: Date): Schedule {
  if (!effective || !profile.number) return { state: 'not-configured', dueAt: null, windowEndsAt: null, nextVisitAt: null, topUpDueAt: null };
  const { rule } = effective;
  const base = Date.parse(profile.lastQualifyingAt ?? profile.addedAt);
  const windowEndsAt = new Date(base + rule.inactivityDays * DAY);
  const dueAt = new Date(base + (rule.inactivityDays - rule.marginDays) * DAY);
  const visitBase = profile.lastVisitAt ? Date.parse(profile.lastVisitAt) + rule.visitEveryDays * DAY : now.getTime();
  const retryAt = profile.retentionFailures && profile.lastRetentionTryAt ? Date.parse(profile.lastRetentionTryAt) + RETRY_AFTER_MS : null;
  const dueVisit = dueAt.getTime() <= now.getTime() ? Math.max(dueAt.getTime(), retryAt ?? 0) : dueAt.getTime();
  const nextVisitAt = new Date(Math.min(visitBase, dueVisit));
  const topUpBase = Date.parse(profile.lastTopUpAt ?? profile.addedAt);
  const topUpDueAt = rule.topUp?.everyDays ? new Date(topUpBase + rule.topUp.everyDays * DAY) : null;
  let state: Schedule['state'] = 'ok';
  if (profile.retentionFailures > 0) state = 'failed';
  else if (dueAt.getTime() <= now.getTime()) state = 'due';
  else if (rule.proof === 'none') state = 'unproven';
  return { state, dueAt, windowEndsAt, nextVisitAt, topUpDueAt };
}

/** Whether the profile needs the modem now: a visit, a due event, or a retry. */
export function visitNeeded(profile: StoredProfile, effective: EffectiveRule | null, now: Date): boolean {
  const s = schedule(profile, effective, now);
  return s.nextVisitAt !== null && s.nextVisitAt.getTime() <= now.getTime();
}

export interface EventOutcome {
  completed: boolean;
  detail: string;
}

/** What a visit asks of the modem (the active profile is the visited one). */
export interface VisitPorts {
  ussd(code: string): Promise<string | null>;
  call(number: string, minConnectedSeconds: number, answerTimeoutSeconds: number): Promise<EventOutcome>;
  sms(number: string, text: string): Promise<EventOutcome>;
  ping(apn: string, host: string): Promise<EventOutcome>;
  /** Asks a caller to text the visited profile's number, and waits for that SMS to arrive. */
  incomingSms(settings: IncomingSettings): Promise<EventOutcome>;
  /** Waits for a carrier SMS (the rule's senders or pattern) received after `since`. */
  carrierSms(since: Date, timeoutMs: number): Promise<boolean>;
  /** The number a target names, or null when nothing is configured. */
  target(target: RetentionTarget, profile: StoredProfile): string | null;
  aborted(): boolean;
}

export function label(profile: StoredProfile): string {
  return profile.label ?? profile.nickname ?? `profile …${profile.iccid.slice(-4)}`;
}

function warn(store: StateStore, profile: StoredProfile, kind: Parameters<StateStore['event']>[0], severity: 'info' | 'warning' | 'critical', message: string, now: Date): void {
  const last = profile.warnedAt[kind];
  if (last && now.getTime() - Date.parse(last) < WARN_EVERY_MS) return;
  profile.warnedAt[kind] = now.toISOString();
  store.event(kind, severity, profile.id, message);
}

interface Balance {
  amount: number | null;
  validUntil: string | null;
  reply: string | null;
}

export async function readBalance(rule: CarrierRuleBody, ports: Pick<VisitPorts, 'ussd'>): Promise<Balance> {
  if (!rule.ussd.balanceCode) return { amount: null, validUntil: null, reply: null };
  const reply = await ports.ussd(rule.ussd.balanceCode);
  if (!reply) return { amount: null, validUntil: null, reply: null };
  const amountText = capture(rule.ussd.balanceRegex, reply, 'amount');
  const dateText = capture(rule.ussd.validityRegex, reply, 'date');
  return { amount: amountText === null ? null : parseAmount(amountText), validUntil: dateText === null ? null : parseDate(dateText), reply };
}

async function perform(event: QualifyingEvent, rule: CarrierRuleBody, profile: StoredProfile, ports: VisitPorts): Promise<EventOutcome> {
  switch (event) {
    case 'call': {
      const number = rule.call ? ports.target(rule.call.target, profile) : null;
      if (!rule.call || !number) return { completed: false, detail: 'no call target is configured' };
      return ports.call(number, rule.call.minConnectedSeconds, rule.call.answerTimeoutSeconds);
    }
    case 'sms': {
      const number = rule.sms ? ports.target(rule.sms.target, profile) : null;
      if (!rule.sms || !number) return { completed: false, detail: 'no SMS target is configured' };
      return ports.sms(number, rule.sms.text);
    }
    case 'ussd': {
      if (!rule.ussd.balanceCode) return { completed: false, detail: 'no USSD code is configured' };
      const reply = await ports.ussd(rule.ussd.balanceCode);
      return { completed: reply !== null, detail: reply === null ? 'no USSD reply' : 'USSD replied' };
    }
    case 'data':
      if (!rule.data) return { completed: false, detail: 'no data settings' };
      return ports.ping(rule.data.apn, rule.data.host);
    case 'incoming-sms':
      if (!rule.incoming) return { completed: false, detail: 'no incoming settings' };
      return ports.incomingSms(rule.incoming);
    case 'topup':
      return { completed: false, detail: 'a top-up is passive' };
  }
}

/**
 * One visit to the active profile: read the balance, notice a top-up, run the qualifying events in
 * the rule's order until one is proved (when due or forced), and raise the warnings the rule asks
 * for. Mutates the profile and records events; the caller saves.
 */
export async function runVisit(
  store: StateStore,
  profile: StoredProfile,
  effective: EffectiveRule,
  ports: VisitPorts,
  clock: () => Date,
  options: { force: boolean }
): Promise<void> {
  const { rule } = effective;
  const start = clock();
  const name = label(profile);
  const before = await readBalance(rule, ports).catch(() => ({ amount: null, validUntil: null, reply: null }) as Balance);
  let qualified = false;
  if (before.amount !== null) {
    const previous = profile.balance?.amount;
    if (previous !== undefined && before.amount > previous + 0.004) {
      profile.lastTopUpAt = start.toISOString();
      store.event('top-up-seen', 'info', profile.id, `The balance of ${name} went up: a top-up.`);
      if (rule.qualifyingEvents.includes('topup')) {
        profile.lastQualifyingAt = start.toISOString();
        profile.lastQualifyingEvent = 'topup';
        profile.retentionFailures = 0;
        profile.retentionDetail = 'A top-up counted as activity.';
        qualified = true;
      }
    }
    profile.balance = { amount: before.amount, readAt: start.toISOString() };
  }
  if (before.validUntil) profile.validUntil = before.validUntil;

  const due = schedule(profile, effective, start).dueAt;
  if (!qualified && (options.force || (due !== null && due.getTime() <= start.getTime()))) {
    const events = rule.qualifyingEvents.filter((e) => ACTIVE_EVENTS.includes(e));
    const tried: string[] = [];
    let proved: QualifyingEvent | null = null;
    for (const event of events) {
      if (ports.aborted()) break;
      const eventStart = clock();
      // An incoming SMS is proved by its arrival: the number's own balance does not move, and its carrier sends nothing.
      const incoming = event === 'incoming-sms';
      const balanceBefore = rule.proof === 'balance-drop' && !incoming && event !== events[0] ? (await readBalance(rule, ports).catch(() => null))?.amount ?? null : before.amount;
      const outcome = await perform(event, rule, profile, ports).catch((error: unknown) => ({ completed: false, detail: (error as Error).message }));
      let ok = false;
      if (incoming || rule.proof === 'event-completed') ok = outcome.completed;
      else if (rule.proof === 'none') ok = outcome.completed;
      else if (rule.proof === 'charge-sms') ok = outcome.completed && await ports.carrierSms(eventStart, 90_000);
      else if (rule.proof === 'balance-drop') {
        const after = outcome.completed ? await readBalance(rule, ports).catch(() => null) : null;
        ok = Boolean(after?.amount !== null && after?.amount !== undefined && balanceBefore !== null && after.amount < balanceBefore - 0.0001);
        if (after?.amount !== null && after?.amount !== undefined) profile.balance = { amount: after.amount, readAt: clock().toISOString() };
        if (outcome.completed && !ok) outcome.detail = `${outcome.detail}; the balance did not go down`;
      }
      tried.push(`${event}: ${outcome.detail}`);
      if (ok) {
        proved = event;
        break;
      }
    }
    const finished = clock();
    if (proved) {
      profile.lastQualifyingAt = finished.toISOString();
      profile.lastQualifyingEvent = proved;
      profile.retentionFailures = 0;
      profile.lastRetentionTryAt = finished.toISOString();
      if (proved === 'incoming-sms') {
        profile.retentionDetail = 'Proved by its arrival: incoming-sms.';
        store.event('retention-done', 'info', profile.id, `Retention for ${name}: an SMS from a caller arrived.`);
      } else if (rule.proof === 'none') {
        profile.retentionDetail = `Ran ${proved}; the rule has no proof that it counted.`;
        store.event('retention-unproven', 'warning', profile.id, `Retention for ${name} ran (${proved}) but nothing proves it counted: give its carrier rule a proof.`);
      } else {
        profile.retentionDetail = `Proved by ${rule.proof}: ${proved}.`;
        store.event('retention-done', 'info', profile.id, `Retention for ${name}: ${proved} counted (${rule.proof}).`);
      }
    } else if (!ports.aborted()) {
      profile.retentionFailures += 1;
      profile.lastRetentionTryAt = finished.toISOString();
      profile.retentionDetail = (tried.join('; ') || 'No qualifying event the sidecar can run.').slice(0, 300);
      const windowEnds = schedule(profile, effective, finished).windowEndsAt;
      const daysLeft = windowEnds ? Math.floor((windowEnds.getTime() - finished.getTime()) / DAY) : null;
      const severity = profile.retentionFailures >= 2 || (daysLeft !== null && daysLeft <= Math.ceil(rule.marginDays / 2)) ? 'critical' : 'warning';
      store.event('retention-failed', severity, profile.id,
        `Retention for ${name} failed (${profile.retentionDetail})${daysLeft !== null ? `; the carrier's window ends in ${daysLeft} days` : ''}. It retries in a day.`);
    }
  }

  if (rule.lowBalance !== null && profile.balance && profile.balance.amount < rule.lowBalance) {
    warn(store, profile, 'balance-low', 'warning', `The balance of ${name} is ${profile.balance.amount.toFixed(2)}, below ${rule.lowBalance.toFixed(2)}: top it up.`, start);
  }
  const reminderDays = rule.topUp?.reminderDays ?? 7;
  if (profile.validUntil) {
    const left = Math.floor((Date.parse(`${profile.validUntil}T00:00:00Z`) - start.getTime()) / DAY);
    if (left <= reminderDays) warn(store, profile, 'expiry-near', left <= 1 ? 'critical' : 'warning', `${name} is valid until ${profile.validUntil} (${left} days): top it up.`, start);
  }
  const topUpDue = schedule(profile, effective, start).topUpDueAt;
  if (topUpDue) {
    const left = Math.floor((topUpDue.getTime() - start.getTime()) / DAY);
    if (left <= reminderDays) warn(store, profile, 'top-up-due', left <= 1 ? 'critical' : 'warning', `${name} needs a top-up within ${Math.max(0, left)} days.`, start);
  }
  profile.lastVisitAt = clock().toISOString();
}
