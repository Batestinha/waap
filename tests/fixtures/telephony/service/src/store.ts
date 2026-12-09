import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import {
  balanceSchema,
  callSchema,
  carrierIdSchema,
  carrierRuleBodySchema,
  carrierRuleSchema,
  consumerNameSchema,
  eventSchema,
  labelSchema,
  lastActivitySchema,
  lifecycleSchema,
  messageSchema,
  noteSchema,
  networkSchema,
  numberSchema,
  profileIdSchema,
  redactNumbers,
  ruleOverridesSchema,
  type CarrierRuleBody,
  type CarrierRule,
  type TelephonyEvent
} from '../../protocol/src';

/**
 * The sidecar's memory between restarts, one JSON file in the state volume, written whole and
 * renamed into place. It holds what the card cannot tell: which number each profile carries, the
 * carrier rules, retention history, recent SMS (codes masked, unless the number's owner keeps full bodies) and
 * calls, and events. The ICCIDs are here and nowhere else the API reaches.
 *
 * A record is a number more than a profile: it outlives its profile when the number is taken out to a phone,
 * discarded, or its profile goes missing (`onCard` false), and a new profile for the same number can take its place.
 */

const storedProfileSchema = z.object({
  id: profileIdSchema,
  iccid: z.string().regex(/^\d{18,20}$/),
  nickname: z.string().max(64).nullable(),
  serviceProvider: z.string().max(64).nullable(),
  enabled: z.boolean(),
  number: numberSchema.nullable(),
  carrier: carrierIdSchema.nullable(),
  overrides: ruleOverridesSchema,
  home: z.boolean(),
  addedAt: z.string().datetime(),
  lastAttachAt: z.string().datetime().nullable(),
  lastVisitAt: z.string().datetime().nullable(),
  network: networkSchema.nullable(),
  balance: balanceSchema.nullable(),
  validUntil: z.string().nullable(),
  lastQualifyingAt: z.string().datetime().nullable(),
  lastQualifyingEvent: lastActivitySchema.nullable(),
  lastTopUpAt: z.string().datetime().nullable(),
  retentionFailures: z.number().int().min(0),
  lastRetentionTryAt: z.string().datetime().nullable(),
  retentionDetail: z.string().max(300).nullable(),
  /** When each warning was last raised, so a daily check does not repeat it every visit. */
  warnedAt: z.record(z.string(), z.string().datetime()),
  /** The consumer that owns the number (protocol 2), or null: only admins see and use it. */
  owner: consumerNameSchema.nullable().default(null),
  label: labelSchema.nullable().default(null),
  note: noteSchema.nullable().default(null),
  lifecycle: lifecycleSchema.default('active'),
  /** When the lifecycle last changed. */
  lifecycleAt: z.string().datetime().nullable().default(null),
  onCard: z.boolean().default(true),
  collectEveryHours: z.number().int().min(1).max(168).nullable().default(null),
  lastCollectedAt: z.string().datetime().nullable().default(null)
});
export type StoredProfile = z.infer<typeof storedProfileSchema>;

/**
 * A message as the protocol shows it, plus `fullBody`: the text unmasked, kept only when the number's owner keeps full
 * bodies (consumers.ts), and shown only to it.
 */
const storedMessageSchema = messageSchema.extend({
  fullBody: z.string().max(2000).nullable().default(null)
}).strict();
export type StoredMessage = z.infer<typeof storedMessageSchema>;

const stateSchema = z.object({
  version: z.literal(1),
  /** Made with the state: readers of the event sequence tell a replaced state by it (hello.stateId). */
  stateId: z.string().uuid().default(() => randomUUID()),
  profiles: z.array(storedProfileSchema),
  carriers: z.array(carrierRuleSchema),
  messages: z.array(storedMessageSchema),
  calls: z.array(callSchema),
  events: z.array(eventSchema),
  eventSeq: z.number().int().min(0)
});
export type State = z.infer<typeof stateSchema>;

const KEEP_MESSAGES_MS = 30 * 24 * 60 * 60_000;
const KEEP_CALLS = 500;
const KEEP_EVENTS = 1000;

export function profileIdOf(iccid: string): string {
  return `p${createHash('sha256').update(`telephony-profile:${iccid}`).digest('hex').slice(0, 12)}`;
}

export function newProfile(iccid: string, now: Date): StoredProfile {
  return {
    id: profileIdOf(iccid),
    iccid,
    nickname: null,
    serviceProvider: null,
    enabled: false,
    number: null,
    carrier: null,
    overrides: {},
    home: false,
    addedAt: now.toISOString(),
    lastAttachAt: null,
    lastVisitAt: null,
    network: null,
    balance: null,
    validUntil: null,
    lastQualifyingAt: null,
    lastQualifyingEvent: null,
    lastTopUpAt: null,
    retentionFailures: 0,
    lastRetentionTryAt: null,
    retentionDetail: null,
    warnedAt: {},
    owner: null,
    label: null,
    note: null,
    lifecycle: 'active',
    lifecycleAt: null,
    onCard: true,
    collectEveryHours: null,
    lastCollectedAt: null
  };
}

export class StateStore {
  readonly state: State;

  constructor(private readonly file: string, private readonly journalFile: string, private readonly clock: () => Date = () => new Date()) {
    this.state = this.load();
  }

  private load(): State {
    try {
      return stateSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // A broken file is kept for a person to look at; the sidecar starts empty and re-reads the card.
        try {
          renameSync(this.file, `${this.file}.broken-${Date.now()}`);
        } catch {
          // Nothing to keep.
        }
        this.journal('state', 'unreadable', (error as Error).message);
      }
      return { version: 1, stateId: randomUUID(), profiles: [], carriers: [], messages: [], calls: [], events: [], eventSeq: 0 };
    }
  }

  save(): void {
    const now = this.clock().getTime();
    this.state.messages = this.state.messages.filter((m) => now - Date.parse(m.receivedAt) < KEEP_MESSAGES_MS);
    this.state.calls = this.state.calls.slice(-KEEP_CALLS);
    this.state.events = this.state.events.slice(-KEEP_EVENTS);
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  journal(op: string, outcome: string, detail = ''): void {
    const line = JSON.stringify({ at: this.clock().toISOString(), op, outcome, detail: redactNumbers(detail).slice(0, 400) });
    try {
      if ((statSync(this.journalFile, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) renameSync(this.journalFile, `${this.journalFile}.1`);
      appendFileSync(this.journalFile, `${line}\n`, { mode: 0o600 });
    } catch {
      // The journal is evidence, never a reason to fail a step.
    }
  }

  event(kind: TelephonyEvent['kind'], severity: TelephonyEvent['severity'], profileId: string | null, message: string): TelephonyEvent {
    const event: TelephonyEvent = {
      seq: ++this.state.eventSeq,
      kind,
      severity,
      profileId,
      at: this.clock().toISOString(),
      message: redactNumbers(message).slice(0, 400)
    };
    this.state.events.push(event);
    this.journal('event', kind, message);
    return event;
  }

  profile(id: string): StoredProfile | undefined {
    return this.state.profiles.find((p) => p.id === id);
  }

  profileByIccid(iccid: string): StoredProfile | undefined {
    return this.state.profiles.find((p) => sameIccid(p.iccid, iccid));
  }

  /** The record that carries a number, whatever its lifecycle (a number is never carried twice). */
  profileByNumber(number: string): StoredProfile | undefined {
    return this.state.profiles.find((p) => p.number === number);
  }

  carrier(id: string): CarrierRule | undefined {
    return this.state.carriers.find((c) => c.id === id);
  }

  /**
   * Seed rules as the image ships them. A new seed is added; a seed nobody edited follows the image's
   * version; a rule an operator edited stays as they left it.
   */
  applySeeds(seeds: Record<string, CarrierRuleBody>): string[] {
    const changed: string[] = [];
    const now = this.clock().toISOString();
    for (const [id, body] of Object.entries(seeds)) {
      const rule = carrierRuleBodySchema.parse(body);
      const stored = this.carrier(id);
      if (!stored) {
        this.state.carriers.push({ id, rule, origin: 'seed', version: 1, updatedAt: now, updatedBy: null });
        changed.push(id);
      } else if (stored.origin === 'seed' && JSON.stringify(stored.rule) !== JSON.stringify(rule)) {
        stored.rule = rule;
        stored.version += 1;
        stored.updatedAt = now;
        changed.push(id);
      }
    }
    return changed;
  }

  putCarrier(id: string, rule: CarrierRuleBody, updatedBy: string): { before: CarrierRule | null; after: CarrierRule } {
    const parsed = carrierRuleBodySchema.parse(rule);
    const stored = this.carrier(id);
    const now = this.clock().toISOString();
    if (!stored) {
      const after: CarrierRule = { id, rule: parsed, origin: 'edited', version: 1, updatedAt: now, updatedBy };
      this.state.carriers.push(after);
      return { before: null, after };
    }
    const before = structuredClone(stored);
    stored.rule = parsed;
    stored.origin = 'edited';
    stored.version += 1;
    stored.updatedAt = now;
    stored.updatedBy = updatedBy;
    return { before, after: stored };
  }
}

/**
 * ICCIDs as the card and the modem print them differ in padding (a trailing F) and whether the check
 * digit is there: equal, or one is the other plus one trailing digit. Never a shorter prefix:
 * consecutive profiles of one carrier differ only in their last digits.
 */
export function sameIccid(a: string, b: string): boolean {
  const x = a.replace(/\D/g, '');
  const y = b.replace(/\D/g, '');
  if (x.length < 18 || y.length < 18) return false;
  if (x.length === y.length) return x === y;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return long.length - short.length === 1 && long.startsWith(short);
}
