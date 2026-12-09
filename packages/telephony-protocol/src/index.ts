/**
 * The protocol between Columbarium (a telephony service) and its consumers: the cellular modem whose eSIM card holds
 * prepaid numbers, and the numbers' owners.
 *
 * Transport: HTTP/1.1 with JSON bodies over Unix sockets, one per consumer, each mounted only by its consumer. The
 * socket a request comes in on is its consumer: nothing in a request names one. Routes start with /v2. Protocol 1,
 * which knew one consumer and WhatsApp's codes only, is retired. Numbers are E.164 digits without "+", and travel only
 * in bodies. Verification codes are handed out once, only to the lease that asked for them, and never logged by either
 * side.
 *
 * Who decides what: a consumer decides which of its numbers needs a code and when, and what to tell people. The
 * service owns the modem and its card: which profile is active, when retention runs, and the carrier rules (data an
 * admin edits, never code). An admin gives numbers their owners; an owner sees and uses its own numbers only.
 *
 * The modem has one SIM interface, so only one profile of the card is active at a time. Everything that needs a
 * number reachable takes a lease; leases run one at a time, by priority.
 */
import { z } from 'zod';

export const TELEPHONY_PROTOCOL = 2;
export const SUPPORTED_TELEPHONY_PROTOCOLS = [2] as const;
/** Every route starts with it. */
export const V2_PREFIX = '/v2';
/** The socket inside each consumer's volume. */
export const TELEPHONY_SOCKET_NAME = 'telephony.sock';

export const numberSchema = z.string().regex(/^[1-9]\d{6,14}$/, 'E.164 digits without +');
/** Opaque ids the service gives profiles; never an ICCID (that identifies the card's subscription). */
export const profileIdSchema = z.string().regex(/^p[0-9a-f]{12}$/);
export const carrierIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/);

export const consumerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, 'a-z, 0-9 and -, starting with a letter');
/** `admin`: the card, carrier rules, owners and every number. `consumer`: only the numbers it owns. */
export const consumerRoleSchema = z.enum(['admin', 'consumer']);
export type ConsumerRole = z.infer<typeof consumerRoleSchema>;

// ---- Carrier rules: data, never code ------------------------------------------------------------

/**
 * What keeps a prepaid number alive differs per carrier and plan, and carriers change it. The service ships seed
 * rules marked `unconfirmed`; an admin confirms or edits them, and may add carriers. A seed never overwrites a rule
 * an admin edited.
 *
 * Qualifying events, tried in the rule's order until one is proved:
 *   call          an outgoing call that connects for at least `call.minConnectedSeconds`
 *   sms           an outgoing SMS
 *   ussd          a USSD request (some carriers count it; most do not)
 *   data          a small data transfer through the modem's own IP stack (never the host's network)
 *   topup         passive: a balance that went up between two reads counts as activity
 *   incoming-sms  an SMS the number receives from a caller (another service instance, on its own modem, whose line
 *                 the carrier charges): proved by its arrival. For carriers that keep a number alive when it
 *                 receives paid traffic.
 */
export const qualifyingEventSchema = z.enum(['call', 'sms', 'ussd', 'data', 'topup', 'incoming-sms']);
export type QualifyingEvent = z.infer<typeof qualifyingEventSchema>;
export const ACTIVE_EVENTS: ReadonlyArray<QualifyingEvent> = ['call', 'sms', 'ussd', 'data', 'incoming-sms'];

/** Where a retention call or SMS goes: a fixed number, the card's next profile, or the install's default. */
export const retentionTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('number'), number: numberSchema }).strict(),
  z.object({ kind: z.literal('next-profile') }).strict(),
  z.object({ kind: z.literal('configured-default') }).strict()
]);
export type RetentionTarget = z.infer<typeof retentionTargetSchema>;

/**
 * Proof that a qualifying event counted:
 *   balance-drop     the balance read by USSD went down across the event
 *   charge-sms       the carrier sent a charge SMS (its senders or pattern) within 90 s
 *   event-completed  the event itself completed: the call stayed connected for minConnectedSeconds,
 *                    the SMS got a message reference, the USSD a reply, the ping an answer
 *   none             runs the event and warns that nothing proved it counted
 */
export const proofSchema = z.enum(['balance-drop', 'charge-sms', 'event-completed', 'none']);

const ussdCodeSchema = z.string().regex(/^[*#0-9]{2,32}$/, 'A USSD code such as *#100#');

function compiles(pattern: string | null | undefined): boolean {
  if (pattern === null || pattern === undefined) return true;
  try {
    new RegExp(pattern, 'iu');
    return true;
  } catch {
    return false;
  }
}
const patternSchema = z.string().min(1).max(400).refine(compiles, 'Not a valid regular expression.').nullable();

export const callSettingsSchema = z.object({
  minConnectedSeconds: z.number().int().min(1).max(600),
  /** Give up when the call does not connect within this many seconds. */
  answerTimeoutSeconds: z.number().int().min(10).max(120).default(45),
  target: retentionTargetSchema
}).strict();
export const smsSettingsSchema = z.object({
  target: retentionTargetSchema,
  text: z.string().min(1).max(140)
}).strict();
/** A caller's name, as the bank's COLUMBARIUM_CALLERS lists it. */
export const callerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

/** An incoming SMS: what the caller sends, and which caller (else any that answers, in the order configured). */
export const incomingSettingsSchema = z.object({
  text: z.string().min(1).max(140),
  caller: callerNameSchema.nullable().default(null)
}).strict();
export type IncomingSettings = z.infer<typeof incomingSettingsSchema>;

export const topUpSchema = z.object({
  everyDays: z.number().int().min(1).max(3650).nullable(),
  reminderDays: z.number().int().min(0).max(365)
}).strict();

/** ISO 3166-1 alpha-2, upper case: the country whose carrier the rule describes. */
export const countrySchema = z.string().regex(/^[A-Z]{2}$/, 'An ISO 3166-1 alpha-2 code such as PT');

/**
 * One carrier rule. `balanceRegex` captures the amount (named group `amount`, or the first group; "12,34" and "12.34"
 * both read). `validityRegex` captures a date (named group `date`, or the first group: dd-mm-yyyy, dd/mm/yyyy,
 * dd.mm.yyyy or yyyy-mm-dd).
 */
const ruleObjectSchema = z.object({
  name: z.string().trim().min(1).max(60),
  /** `confirmed` once someone checked the carrier's terms; seeds start `unconfirmed`. */
  status: z.enum(['unconfirmed', 'confirmed']),
  /** Where the values come from: terms, a support answer, a third-party page. */
  source: z.string().trim().max(500),
  /** Where the carrier operates; null for a rule written before rules had countries. */
  country: countrySchema.nullable().default(null),
  /** Days without a qualifying event after which the carrier stops or cancels the number. */
  inactivityDays: z.number().int().min(1).max(3650),
  /** Act this many days before the window ends. */
  marginDays: z.number().int().min(0).max(3650),
  /** Every profile is enabled at least this often to receive queued SMS and read the balance. */
  visitEveryDays: z.number().int().min(1).max(365),
  qualifyingEvents: z.array(qualifyingEventSchema).min(1).max(6)
    .refine((events) => new Set(events).size === events.length, 'An event is listed twice.'),
  call: callSettingsSchema.nullable(),
  sms: smsSettingsSchema.nullable(),
  incoming: incomingSettingsSchema.nullable().default(null),
  ussd: z.object({
    balanceCode: ussdCodeSchema.nullable(),
    balanceRegex: patternSchema,
    validityRegex: patternSchema,
    ownNumberCode: ussdCodeSchema.nullable()
  }).strict(),
  data: z.object({
    apn: z.string().trim().min(1).max(64),
    /** A host the modem pings through its own IP stack. */
    host: z.string().trim().regex(/^[a-z0-9.-]{1,253}$/i)
  }).strict().nullable(),
  /** SMS the carrier sends about charges, top-ups or expiry: their senders and a pattern. */
  chargeSms: z.object({
    senders: z.array(z.string().trim().min(1).max(20)).max(10),
    regex: patternSchema
  }).strict(),
  proof: proofSchema,
  /** Warn when the balance falls below this (the carrier's currency). */
  lowBalance: z.number().min(0).max(10_000).nullable(),
  /** Plans that need a recharge every so often: the service cannot top up, so it reminds. */
  topUp: topUpSchema.nullable()
}).strict();

function checkRule(rule: z.infer<typeof ruleObjectSchema>, ctx: z.RefinementCtx): void {
  const fail = (message: string, path: Array<string | number>) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  if (rule.marginDays >= rule.inactivityDays) fail('The margin must be shorter than the inactivity window.', ['marginDays']);
  if (rule.qualifyingEvents.includes('call') && !rule.call) fail('A call event needs call settings.', ['call']);
  if (rule.qualifyingEvents.includes('sms') && !rule.sms) fail('An SMS event needs SMS settings.', ['sms']);
  if (rule.qualifyingEvents.includes('incoming-sms') && !rule.incoming) fail('An incoming SMS event needs incoming settings.', ['incoming']);
  if (rule.qualifyingEvents.includes('ussd') && !rule.ussd.balanceCode) fail('A USSD event needs a USSD code.', ['ussd', 'balanceCode']);
  if (rule.qualifyingEvents.includes('data') && !rule.data) fail('A data event needs data settings.', ['data']);
  if (rule.proof === 'balance-drop' && !(rule.ussd.balanceCode && rule.ussd.balanceRegex)) {
    fail('Proof by balance needs the balance USSD code and its pattern.', ['proof']);
  }
  if (rule.proof === 'charge-sms' && !(rule.chargeSms.regex || rule.chargeSms.senders.length)) {
    fail('Proof by charge SMS needs its senders or pattern.', ['proof']);
  }
}

export const carrierRuleBodySchema = ruleObjectSchema.superRefine(checkRule);
export type CarrierRuleBody = z.infer<typeof carrierRuleBodySchema>;

export const carrierRuleSchema = z.object({
  id: carrierIdSchema,
  rule: carrierRuleBodySchema,
  /** seed: as shipped. edited: changed by an admin (seeds never overwrite it). */
  origin: z.enum(['seed', 'edited']),
  version: z.number().int().min(1),
  updatedAt: z.string().datetime(),
  /** Who changed it, as its admin names itself. */
  updatedBy: z.string().max(120).nullable()
}).strict();
export type CarrierRule = z.infer<typeof carrierRuleSchema>;
export const carrierListSchema = z.object({ carriers: z.array(carrierRuleSchema) }).strict();
export const carrierPutSchema = z.object({ rule: carrierRuleBodySchema, updatedBy: z.string().trim().min(1).max(120) }).strict();

/**
 * Per-profile overrides of a carrier rule, field by field: the effective rule is the carrier's with these on top,
 * validated as a whole.
 */
export const ruleOverridesSchema = z.object({
  inactivityDays: z.number().int().min(1).max(3650).optional(),
  marginDays: z.number().int().min(0).max(3650).optional(),
  visitEveryDays: z.number().int().min(1).max(365).optional(),
  qualifyingEvents: z.array(qualifyingEventSchema).min(1).max(6).optional(),
  call: callSettingsSchema.nullable().optional(),
  sms: smsSettingsSchema.nullable().optional(),
  proof: proofSchema.optional(),
  lowBalance: z.number().min(0).max(10_000).nullable().optional(),
  topUp: topUpSchema.nullable().optional()
}).strict();
export type RuleOverrides = z.infer<typeof ruleOverridesSchema>;

// ---- Modem, card and numbers --------------------------------------------------------------------

export const networkSchema = z.object({
  registered: z.boolean(),
  roaming: z.boolean(),
  /** gsm, umts, lte or null when not registered. */
  rat: z.enum(['gsm', 'umts', 'lte']).nullable(),
  operator: z.string().max(40).nullable(),
  /** 0..100 from the modem's signal quality, null when unknown. */
  signal: z.number().int().min(0).max(100).nullable()
}).strict();
export type Network = z.infer<typeof networkSchema>;

export const balanceSchema = z.object({
  amount: z.number(),
  readAt: z.string().datetime()
}).strict();

export const retentionStateSchema = z.enum([
  /** The last qualifying event is proved and the next one is not due yet. */
  'ok',
  /** A qualifying event is due now (it runs at the next visit). */
  'due',
  /** Every qualifying event failed or was not proved at the last try. */
  'failed',
  /** The rule's proof is `none`: events run, nothing proves they counted. */
  'unproven',
  /** The profile has no number or no carrier: nothing is scheduled. */
  'not-configured'
]);

/**
 * Where a number stands on the platform:
 *   active     on the card: visited, kept alive, leased;
 *   leaving    being taken out to a phone (the carrier issues a new eSIM or SIM for it): nothing runs on it, and its
 *              profile stays on the card until the phone works;
 *   out        in a phone: its profile is off the card; the platform still keeps it alive where a caller can
 *              (incoming-sms), and otherwise reminds its owner before its deadline;
 *   discarded  given up (spam, no longer needed): nothing keeps it alive.
 */
export const lifecycleSchema = z.enum(['active', 'leaving', 'out', 'discarded']);
export type Lifecycle = z.infer<typeof lifecycleSchema>;

/** The last activity that counted: an event the service ran or saw, or `reported` by its owner for a number in a phone. */
export const lastActivitySchema = z.union([qualifyingEventSchema, z.literal('reported')]);
export type LastActivity = z.infer<typeof lastActivitySchema>;

export const labelSchema = z.string().trim().min(1).max(80);
export const noteSchema = z.string().trim().min(1).max(500);

export const profileSchema = z.object({
  id: profileIdSchema,
  /** The ICCID's last 4 digits, to tell profiles apart on the card. */
  iccidTail: z.string().regex(/^\d{4}$/),
  nickname: z.string().max(64).nullable(),
  /** As the profile names its operator. */
  serviceProvider: z.string().max(64).nullable(),
  enabled: z.boolean(),
  number: numberSchema.nullable(),
  carrier: carrierIdSchema.nullable(),
  overrides: ruleOverridesSchema,
  /** The profile enabled while nothing else needs the modem. */
  home: z.boolean(),
  addedAt: z.string().datetime(),
  lastAttachAt: z.string().datetime().nullable(),
  lastVisitAt: z.string().datetime().nullable(),
  network: networkSchema.nullable(),
  balance: balanceSchema.nullable(),
  /** As the carrier's USSD reply states it (yyyy-mm-dd). */
  validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  /** The last activity that counted (proved, run with proof `none`, or reported), and what it was. */
  lastQualifyingAt: z.string().datetime().nullable(),
  lastQualifyingEvent: lastActivitySchema.nullable(),
  /** The last top-up the service saw (balance went up). */
  lastTopUpAt: z.string().datetime().nullable(),
  retention: z.object({
    state: retentionStateSchema,
    /** When the next qualifying event is due, and when the carrier's window ends. */
    dueAt: z.string().datetime().nullable(),
    windowEndsAt: z.string().datetime().nullable(),
    nextVisitAt: z.string().datetime().nullable(),
    /** Where the effective rule comes from. */
    ruleOrigin: z.enum(['seed', 'edited', 'override']).nullable(),
    failures: z.number().int().min(0),
    detail: z.string().max(300).nullable()
  }).strict(),
  /** The consumer that owns the number, or null: only admins see and use it. */
  owner: consumerNameSchema.nullable(),
  /** What the number is for ("given to the gym"). */
  label: labelSchema.nullable(),
  note: noteSchema.nullable(),
  lifecycle: lifecycleSchema,
  /** Its profile is on the card. False once it was taken out, or when its profile went missing. */
  onCard: z.boolean(),
  /** Enabled this often to pick up SMS the network holds while it is off the air; null: only retention visits. */
  collectEveryHours: z.number().int().min(1).max(168).nullable(),
  lastCollectedAt: z.string().datetime().nullable()
}).strict();
export type Profile = z.infer<typeof profileSchema>;
export const profileListSchema = z.object({ profiles: z.array(profileSchema) }).strict();

/** An owner may change its own numbers' label, note and collectEveryHours; everything else is an admin's. */
export const profilePatchSchema = z.object({
  number: numberSchema.nullable().optional(),
  carrier: carrierIdSchema.nullable().optional(),
  nickname: z.string().trim().min(1).max(64).nullable().optional(),
  overrides: ruleOverridesSchema.optional(),
  home: z.literal(true).optional(),
  owner: consumerNameSchema.nullable().optional(),
  label: labelSchema.nullable().optional(),
  note: noteSchema.nullable().optional(),
  collectEveryHours: z.number().int().min(1).max(168).nullable().optional(),
  updatedBy: z.string().trim().min(1).max(120)
}).strict();

/** Deleting a profile from the card cannot be undone: the request names the ICCID's last 4 digits. */
export const profileDeleteSchema = z.object({
  iccidTail: z.string().regex(/^\d{4}$/),
  updatedBy: z.string().trim().min(1).max(120)
}).strict();

const iccidTailSchema = z.string().regex(/^\d{4}$/);
const byField = { updatedBy: z.string().trim().min(1).max(120) };

/**
 * A change of a number's lifecycle (`POST /v2/profiles/:id/lifecycle`), by an admin or the number's owner:
 *   take-out   active → leaving: stop using it while the carrier moves it to a phone;
 *   cancel     leaving → active: the move did not happen;
 *   taken-out  leaving → out: the phone works; its profile is deleted from the card (name the ICCID's last 4 digits);
 *   discard    → discarded; with `iccidTail`, its profile is deleted from the card too;
 *   restore    discarded → active (its profile on the card) or out (not);
 *   bring-back out or discarded → active: `profileId`, a new profile for the same number downloaded to the card,
 *              becomes this number's (admins only: a new profile has no owner yet);
 *   activity   out: its owner used it in its phone, which counts as its activity.
 */
export const lifecycleRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('take-out'), ...byField }).strict(),
  z.object({ action: z.literal('cancel'), ...byField }).strict(),
  z.object({ action: z.literal('taken-out'), iccidTail: iccidTailSchema, ...byField }).strict(),
  z.object({ action: z.literal('discard'), iccidTail: iccidTailSchema.optional(), ...byField }).strict(),
  z.object({ action: z.literal('restore'), ...byField }).strict(),
  z.object({ action: z.literal('bring-back'), profileId: profileIdSchema, ...byField }).strict(),
  z.object({ action: z.literal('activity'), ...byField }).strict()
]);
export type LifecycleRequest = z.infer<typeof lifecycleRequestSchema>;

/** What the modem and card are doing, as the asking consumer may see it. */
export const helloSchema = z.object({
  protocols: z.array(z.number().int()),
  revision: z.string(),
  modem: z.object({
    /** The modem's AT port answers. */
    present: z.boolean(),
    model: z.string().nullable(),
    firmware: z.string().nullable(),
    simReady: z.boolean(),
    network: networkSchema.nullable()
  }),
  card: z.object({
    /** The eUICC answers (lpac reads it). */
    present: z.boolean(),
    /** How many of its numbers the consumer sees (an admin: all). */
    profiles: z.number().int().min(0),
    /** Free space in bytes, when the card says; admins only. */
    freeBytes: z.number().int().min(0).nullable()
  }),
  /** The active profile, when the consumer sees it. */
  activeProfileId: profileIdSchema.nullable(),
  busy: z.boolean(),
  /** What holds the modem now. */
  holder: z.enum(['registration', 'check', 'send', 'retention', 'download', 'home']).nullable(),
  /**
   * The service's state, and its newest event's sequence number (0: none yet). Event numbers belong to one state: a
   * reader whose cursor names another state starts again from 0.
   */
  stateId: z.string().max(64),
  lastEventSeq: z.number().int().min(0),
  /** Who the socket says is asking. */
  consumer: z.object({ name: consumerNameSchema, role: consumerRoleSchema })
});
// Not strict: the service and its consumers are released apart, so a field a newer service adds must not make an
// older consumer lose its page.
export type Hello = z.infer<typeof helloSchema>;

// ---- Leases: a number reachable for a while, and the code that reaches it ------------------------

export const leaseStateSchema = z.enum(['queued', 'switching', 'attaching', 'ready', 'failed', 'released', 'expired']);
export const LEASE_MAX_MS = 40 * 60_000;

/**
 * What a code lease waits for, or what a consumer watches for on its numbers outside leases. An SMS counts when its
 * sender is one of `senders` (as the SMS names it, a name or digits; case ignored) and `pattern` finds the code in its
 * text (case ignored): the named group `code`, else the first group, else the whole match. Without a pattern, a code
 * is 4 to 8 digits, optionally split once by a dash or a space. Without senders, any sender counts. `name` says whose
 * code it is ("WhatsApp"), for the events that tell of it. The code is masked wherever it appears in the stored text.
 */
export const codeExpectSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  senders: z.array(z.string().trim().min(1).max(32)).min(1).max(10).optional(),
  pattern: z.string().min(1).max(200).refine(compiles, 'Not a valid regular expression.').optional()
}).strict().refine((e) => e.senders !== undefined || e.pattern !== undefined, 'Name senders or a pattern.');
export type CodeExpect = z.infer<typeof codeExpectSchema>;

/** A code as the service hands it out: letters or digits, separators removed. */
export const codeSchema = z.string().regex(/^[A-Za-z0-9]{4,12}$/);

export const leaseRequestSchema = z.object({
  number: numberSchema,
  /** A label for the journal and the queue, such as "bank sign-up". */
  purpose: z.string().trim().min(1).max(40),
  /** A code lease: what it waits for. Without it, the lease only makes the number reachable. */
  expect: codeExpectSchema.optional(),
  /** How long the number stays reachable once ready; at most LEASE_MAX_MS. */
  ttlMs: z.number().int().min(60_000).max(LEASE_MAX_MS).optional()
}).strict();
export const leaseSchema = z.object({
  id: z.string().uuid(),
  number: numberSchema,
  purpose: z.string().max(40),
  profileId: profileIdSchema,
  state: leaseStateSchema,
  /** Why the lease failed, or what it waits for, without numbers. */
  detail: z.string().max(300).nullable(),
  createdAt: z.string().datetime(),
  readyAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  expectsCode: z.boolean(),
  /** A code arrived for this lease and waits to be collected (GET /v2/leases/:id/code). */
  codeWaiting: z.boolean()
}).strict();
export type Lease = z.infer<typeof leaseSchema>;

/** The code that reached the lease's number, handed out once. */
export const leaseCodeSchema = z.object({
  code: codeSchema.nullable(),
  receivedAt: z.string().datetime().nullable(),
  /** The code was already handed out. */
  collected: z.boolean()
}).strict();
export type LeaseCode = z.infer<typeof leaseCodeSchema>;

// ---- Messages, calls, events --------------------------------------------------------------------

/**
 * An SMS one of the consumer's numbers received. `code`: it carried a code a lease waited for or a consumer watched
 * for, which is masked (•) unless the consumer reads its numbers' SMS whole. `carrier`: from the number's carrier.
 */
export const messageSchema = z.object({
  id: z.string().uuid(),
  profileId: profileIdSchema.nullable(),
  /** As the SMS names its sender: a number (digits) or a name such as "WhatsApp". */
  sender: z.string().max(32),
  body: z.string().max(2000),
  kind: z.enum(['code', 'carrier', 'other']),
  /** The network's timestamp, then when the modem gave it to the service. */
  sentAt: z.string().datetime().nullable(),
  receivedAt: z.string().datetime()
}).strict();
export type Message = z.infer<typeof messageSchema>;

export const callSchema = z.object({
  id: z.string().uuid(),
  profileId: profileIdSchema.nullable(),
  direction: z.enum(['in', 'out']),
  peer: z.string().max(32).nullable(),
  startedAt: z.string().datetime(),
  connectedSeconds: z.number().int().min(0),
  result: z.enum(['connected', 'not-answered', 'busy', 'failed', 'missed'])
}).strict();
export type Call = z.infer<typeof callSchema>;

/**
 * Among them:
 *   unsolicited-code    a watched-for code reached a number while no lease waited for it;
 *   lifecycle           a number was taken out, discarded, restored or brought back;
 *   profile-missing     a number's profile left the card without being deleted here;
 *   retention-reminder  a number in a phone needs activity only its owner can give it, by a date.
 */
export const eventKindSchema = z.enum([
  'unsolicited-code',
  'retention-done',
  'retention-failed',
  'retention-unproven',
  'balance-low',
  'top-up-due',
  'expiry-near',
  'top-up-seen',
  'profile-added',
  'modem-missing',
  'modem-back',
  'card-missing',
  'lifecycle',
  'profile-missing',
  'retention-reminder'
]);
export const eventSchema = z.object({
  seq: z.number().int().min(1),
  kind: eventKindSchema,
  severity: z.enum(['info', 'warning', 'critical']),
  profileId: profileIdSchema.nullable(),
  at: z.string().datetime(),
  /** Without numbers or codes. */
  message: z.string().max(400)
}).strict();
export type TelephonyEvent = z.infer<typeof eventSchema>;

// ---- Sending ------------------------------------------------------------------------------------

/** One SMS (160 GSM characters, or 70 others), sent from a profile the consumer owns. */
export const outboxRequestSchema = z.object({
  profileId: profileIdSchema,
  to: numberSchema,
  text: z.string().min(1).max(160)
}).strict();
export const outboxSchema = z.object({
  id: z.string().uuid(),
  profileId: profileIdSchema,
  state: z.enum(['queued', 'sending', 'sent', 'failed']),
  /** The network's message reference, once sent. */
  reference: z.number().int().nullable(),
  error: z.string().max(300).nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
}).strict();
export type Outbox = z.infer<typeof outboxSchema>;

// ---- The card: downloads, USSD, retention runs (admins) -----------------------------------------

/**
 * `activationCode` is the carrier's LPA string (`LPA:1$<SM-DP+>$<matching id>`), from its QR code. It is single-use and
 * treated like a code: never logged or echoed.
 */
export const downloadRequestSchema = z.object({
  activationCode: z.string().trim().regex(/^LPA:1\$[^$\s]{3,255}\$[^$\s]{0,255}(\$[^$\s]{0,255})?$/i, 'An LPA:1$… activation code'),
  confirmationCode: z.string().trim().min(1).max(32).optional(),
  number: numberSchema.optional(),
  carrier: carrierIdSchema.optional(),
  nickname: z.string().trim().min(1).max(64).optional(),
  updatedBy: z.string().trim().min(1).max(120)
}).strict();
export const downloadSchema = z.object({
  id: z.string().uuid(),
  state: z.enum(['queued', 'downloading', 'done', 'failed']),
  profileId: profileIdSchema.nullable(),
  error: z.string().max(300).nullable(),
  updatedAt: z.string().datetime()
}).strict();
export type Download = z.infer<typeof downloadSchema>;

export const ussdRequestSchema = z.object({ code: ussdCodeSchema }).strict();
export const ussdResultSchema = z.object({
  reply: z.string().max(1000).nullable(),
  /** What the profile's balance and validity patterns read from the reply. */
  balance: z.number().nullable(),
  validUntil: z.string().nullable()
}).strict();

export const retentionRunSchema = z.object({ force: z.boolean().default(false) }).strict();

export const errorSchema = z.object({ error: z.string(), message: z.string() }).strict();

/** Routes (method + path) → request and response schemas. `admin`: admins only. */
export const routes = {
  hello: { method: 'GET', path: '/v2/hello', response: helloSchema },
  carriers: { method: 'GET', path: '/v2/carriers', response: carrierListSchema },
  putCarrier: { method: 'PUT', path: '/v2/carriers/:id', request: carrierPutSchema, response: carrierRuleSchema, admin: true },
  deleteCarrier: { method: 'DELETE', path: '/v2/carriers/:id', admin: true },
  profiles: { method: 'GET', path: '/v2/profiles', response: profileListSchema },
  // An owner may patch its own numbers' label, note and collectEveryHours; everything else is an admin's.
  patchProfile: { method: 'PATCH', path: '/v2/profiles/:id', request: profilePatchSchema, response: profileSchema },
  lifecycle: { method: 'POST', path: '/v2/profiles/:id/lifecycle', request: lifecycleRequestSchema, response: profileSchema },
  deleteProfile: { method: 'POST', path: '/v2/profiles/:id/delete', request: profileDeleteSchema, admin: true },
  ussd: { method: 'POST', path: '/v2/profiles/:id/ussd', request: ussdRequestSchema, response: ussdResultSchema, admin: true },
  download: { method: 'POST', path: '/v2/profiles/downloads', request: downloadRequestSchema, response: downloadSchema, admin: true },
  downloadState: { method: 'GET', path: '/v2/profiles/downloads/:id', response: downloadSchema, admin: true },
  lease: { method: 'POST', path: '/v2/leases', request: leaseRequestSchema, response: leaseSchema },
  leaseState: { method: 'GET', path: '/v2/leases/:id', response: leaseSchema },
  leaseCode: { method: 'GET', path: '/v2/leases/:id/code', response: leaseCodeSchema },
  releaseLease: { method: 'DELETE', path: '/v2/leases/:id', response: leaseSchema },
  messages: { method: 'GET', path: '/v2/messages', response: z.object({ messages: z.array(messageSchema) }).strict() },
  send: { method: 'POST', path: '/v2/outbox', request: outboxRequestSchema, response: outboxSchema },
  sendState: { method: 'GET', path: '/v2/outbox/:id', response: outboxSchema },
  calls: { method: 'GET', path: '/v2/calls', response: z.object({ calls: z.array(callSchema) }).strict() },
  events: { method: 'GET', path: '/v2/events', response: z.object({ events: z.array(eventSchema) }).strict() },
  runRetention: { method: 'POST', path: '/v2/retention/:id/run', request: retentionRunSchema, response: profileSchema, admin: true }
} as const;

// ---- Shared helpers -----------------------------------------------------------------------------

/** Digits of 8 or more joined by short runs of separators (spaces, NBSP, bidi marks, dashes). */
const NUMBER_PATTERN = /[+‪-‮⁦-⁩]*\d(?:[\W_]{0,3}\d){7,}[‪-‮⁦-⁩]*/g;

/** For logs and journals: hides anything that looks like a phone number. Codes are never logged at all. */
export function redactNumbers(text: string): string {
  // Dates are set aside first, as a token of letters, which no number can run through, then put back.
  const dates: string[] = [];
  const shielded = text.replace(ISO_DATES, (date) => {
    dates.push(date);
    return DATE_TOKEN;
  });
  let next = 0;
  return shielded.replace(NUMBER_PATTERN, '<number>').replaceAll(DATE_TOKEN, () => dates[next++] ?? '');
}

/** Dates as the service writes them (2027-01-31): eight digits, but no phone number. */
const ISO_DATES = /(?<!\d)(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/g;
const DATE_TOKEN = '\u0001DATE\u0001';

/** A number as people may see it in the console: the last three digits. */
export function maskNumber(number: string): string {
  return `•••${number.slice(-3)}`;
}

/** The effective rule of a profile: the carrier's rule with the profile's overrides on top. */
export function effectiveRule(carrier: CarrierRuleBody, overrides: RuleOverrides): CarrierRuleBody {
  const merged = { ...carrier } as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) merged[key] = value;
  return carrierRuleBodySchema.parse(merged);
}

/** Reads an amount such as "12,34", "12.34" or "1.234,56" from a pattern's capture. */
export function parseAmount(text: string): number | null {
  const cleaned = text.replace(/[^\d,.-]/g, '');
  if (!cleaned) return null;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  const decimal = lastComma > lastDot ? ',' : '.';
  const thousands = decimal === ',' ? /\./g : /,/g;
  const value = Number(cleaned.replace(thousands, '').replace(decimal, '.'));
  return Number.isFinite(value) ? value : null;
}

/** Reads dd-mm-yyyy, dd/mm/yyyy, dd.mm.yyyy, dd-mm-yy or yyyy-mm-dd into yyyy-mm-dd. */
export function parseDate(text: string): string | null {
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  let y: number; let m: number; let d: number;
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else {
    const dmy = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(text);
    if (!dmy) return null;
    [d, m, y] = [Number(dmy[1]), Number(dmy[2]), Number(dmy[3])];
    if (y < 100) y += 2000;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return date.toISOString().slice(0, 10);
}

/** Applies a rule's pattern: the named group (`amount` or `date`), else the first group, else the match. */
export function capture(pattern: string | null, text: string, group: 'amount' | 'date'): string | null {
  if (!pattern) return null;
  const match = new RegExp(pattern, 'iu').exec(text);
  if (!match) return null;
  return match.groups?.[group] ?? match[1] ?? match[0] ?? null;
}
