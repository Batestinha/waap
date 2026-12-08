/**
 * The protocol between the telephony service and its consumers: the cellular modem whose eSIM card
 * holds prepaid numbers. Protocol 1 was written for WABP, the first consumer: its leases wait for
 * WhatsApp's codes, and its consumer is the operator console ("the console", "the core" below).
 *
 * Transport: HTTP/1.1 with JSON bodies over a Unix socket that only the consumer mounts. Numbers
 * are E.164 digits without "+", and travel only in bodies. Verification codes are handed out once,
 * only to the lease that asked for them, and never logged by either side.
 *
 * Who decides what: the core decides which numbers need a code and when, and what to tell people.
 * The sidecar owns the modem and its card: which profile is active, when retention runs, and the
 * carrier rules (data the operator edits, never code).
 *
 * The modem has one SIM interface, so only one profile of the card is active at a time. Everything
 * that needs a number reachable takes a lease; leases run one at a time, by priority.
 */
import { z } from 'zod';

export const TELEPHONY_PROTOCOL = 1;
export const SUPPORTED_TELEPHONY_PROTOCOLS = [1] as const;
/** The socket inside the shared volume. */
export const TELEPHONY_SOCKET_NAME = 'telephony.sock';

export const numberSchema = z.string().regex(/^[1-9]\d{6,14}$/, 'E.164 digits without +');
/** Opaque ids the sidecar gives profiles; never an ICCID (that identifies the card's subscription). */
export const profileIdSchema = z.string().regex(/^p[0-9a-f]{12}$/);
export const carrierIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/);

// ---- Carrier rules: data, never code ------------------------------------------------------------

/**
 * What keeps a prepaid number alive differs per carrier and plan, and carriers change it. The
 * sidecar ships seed rules marked `unconfirmed`; the operator confirms or edits them in the console,
 * and may add carriers. A seed never overwrites a rule the operator edited.
 *
 * Qualifying events, tried in the rule's order until one is proved:
 *   call  an outgoing call that connects for at least `call.minConnectedSeconds`
 *   sms   an outgoing SMS
 *   ussd  a USSD request (some carriers count it; most do not)
 *   data  a small data transfer through the modem's own IP stack (never the host's network)
 *   topup passive: a balance that went up between two reads counts as activity
 */
export const qualifyingEventSchema = z.enum(['call', 'sms', 'ussd', 'data', 'topup']);
export type QualifyingEvent = z.infer<typeof qualifyingEventSchema>;
export const ACTIVE_EVENTS: ReadonlyArray<QualifyingEvent> = ['call', 'sms', 'ussd', 'data'];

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
export const topUpSchema = z.object({
  everyDays: z.number().int().min(1).max(3650).nullable(),
  reminderDays: z.number().int().min(0).max(365)
}).strict();

/**
 * One carrier rule. `balanceRegex` captures the amount (named group `amount`, or the first group;
 * "12,34" and "12.34" both read). `validityRegex` captures a date (named group `date`, or the first
 * group: dd-mm-yyyy, dd/mm/yyyy, dd.mm.yyyy or yyyy-mm-dd).
 */
export const carrierRuleBodySchema = z.object({
  name: z.string().trim().min(1).max(60),
  /** `confirmed` once someone checked the carrier's terms; seeds start `unconfirmed`. */
  status: z.enum(['unconfirmed', 'confirmed']),
  /** Where the values come from: terms, a support answer, a third-party page. */
  source: z.string().trim().max(500),
  /** Days without a qualifying event after which the carrier stops or cancels the number. */
  inactivityDays: z.number().int().min(1).max(3650),
  /** Act this many days before the window ends. */
  marginDays: z.number().int().min(0).max(3650),
  /** Every profile is enabled at least this often to receive queued SMS and read the balance. */
  visitEveryDays: z.number().int().min(1).max(365),
  qualifyingEvents: z.array(qualifyingEventSchema).min(1).max(5)
    .refine((events) => new Set(events).size === events.length, 'An event is listed twice.'),
  call: callSettingsSchema.nullable(),
  sms: smsSettingsSchema.nullable(),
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
  /** Plans that need a recharge every so often: the sidecar cannot top up, so it reminds. */
  topUp: topUpSchema.nullable()
}).strict()
  .refine((rule) => rule.marginDays < rule.inactivityDays, { message: 'The margin must be shorter than the inactivity window.', path: ['marginDays'] })
  .refine((rule) => !rule.qualifyingEvents.includes('call') || rule.call, { message: 'A call event needs call settings.', path: ['call'] })
  .refine((rule) => !rule.qualifyingEvents.includes('sms') || rule.sms, { message: 'An SMS event needs SMS settings.', path: ['sms'] })
  .refine((rule) => !rule.qualifyingEvents.includes('ussd') || rule.ussd.balanceCode, { message: 'A USSD event needs a USSD code.', path: ['ussd', 'balanceCode'] })
  .refine((rule) => !rule.qualifyingEvents.includes('data') || rule.data, { message: 'A data event needs data settings.', path: ['data'] })
  .refine((rule) => rule.proof !== 'balance-drop' || (rule.ussd.balanceCode && rule.ussd.balanceRegex), {
    message: 'Proof by balance needs the balance USSD code and its pattern.', path: ['proof']
  })
  .refine((rule) => rule.proof !== 'charge-sms' || rule.chargeSms.regex || rule.chargeSms.senders.length, {
    message: 'Proof by charge SMS needs its senders or pattern.', path: ['proof']
  });
export type CarrierRuleBody = z.infer<typeof carrierRuleBodySchema>;

export const carrierRuleSchema = z.object({
  id: carrierIdSchema,
  rule: carrierRuleBodySchema,
  /** seed: as shipped. edited: changed by an operator (seeds never overwrite it). */
  origin: z.enum(['seed', 'edited']),
  version: z.number().int().min(1),
  updatedAt: z.string().datetime(),
  /** Who changed it, as the console names the operator. */
  updatedBy: z.string().max(120).nullable()
}).strict();
export type CarrierRule = z.infer<typeof carrierRuleSchema>;
export const carrierListSchema = z.object({ carriers: z.array(carrierRuleSchema) }).strict();
export const carrierPutSchema = z.object({ rule: carrierRuleBodySchema, updatedBy: z.string().trim().min(1).max(120) }).strict();

/**
 * Per-profile overrides of a carrier rule, field by field: the effective rule is the carrier's with
 * these on top, validated as a whole.
 */
export const ruleOverridesSchema = z.object({
  inactivityDays: z.number().int().min(1).max(3650).optional(),
  marginDays: z.number().int().min(0).max(3650).optional(),
  visitEveryDays: z.number().int().min(1).max(365).optional(),
  qualifyingEvents: z.array(qualifyingEventSchema).min(1).max(5).optional(),
  call: callSettingsSchema.nullable().optional(),
  sms: smsSettingsSchema.nullable().optional(),
  proof: proofSchema.optional(),
  lowBalance: z.number().min(0).max(10_000).nullable().optional(),
  topUp: topUpSchema.nullable().optional()
}).strict();
export type RuleOverrides = z.infer<typeof ruleOverridesSchema>;

// ---- Modem, card and profiles -------------------------------------------------------------------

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
  /** The last qualifying event that counted (proved, or run with proof `none`), and what it was. */
  lastQualifyingAt: z.string().datetime().nullable(),
  lastQualifyingEvent: qualifyingEventSchema.nullable(),
  /** The last top-up the sidecar saw (balance went up). */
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
  }).strict()
}).strict();
export type Profile = z.infer<typeof profileSchema>;
export const profileListSchema = z.object({ profiles: z.array(profileSchema) }).strict();

export const profilePatchSchema = z.object({
  number: numberSchema.nullable().optional(),
  carrier: carrierIdSchema.nullable().optional(),
  nickname: z.string().trim().min(1).max(64).nullable().optional(),
  overrides: ruleOverridesSchema.optional(),
  home: z.literal(true).optional(),
  updatedBy: z.string().trim().min(1).max(120)
}).strict();

/** Deleting a profile from the card cannot be undone: the request names the ICCID's last 4 digits. */
export const profileDeleteSchema = z.object({
  iccidTail: z.string().regex(/^\d{4}$/),
  updatedBy: z.string().trim().min(1).max(120)
}).strict();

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
    profiles: z.number().int().min(0),
    /** Free space in bytes, when the card says. */
    freeBytes: z.number().int().min(0).nullable()
  }),
  activeProfileId: profileIdSchema.nullable(),
  busy: z.boolean(),
  /** What holds the modem now. */
  holder: z.enum(['registration', 'check', 'retention', 'download', 'home']).nullable(),
  /**
   * The sidecar's state, and its newest event's sequence number (0: none yet). Event numbers belong to one state: a
   * reader whose cursor names another state starts again from 0.
   */
  stateId: z.string().max(64).optional(),
  lastEventSeq: z.number().int().min(0).optional()
});
// Not strict: the sidecar and the core are released apart, so a field a newer sidecar adds must not
// make an older core lose the telephony page.
export type Hello = z.infer<typeof helloSchema>;

// ---- Leases: a number reachable for a while -----------------------------------------------------

export const leasePurposeSchema = z.enum(['registration', 'check']);
export const leaseStateSchema = z.enum(['queued', 'switching', 'attaching', 'ready', 'failed', 'released', 'expired']);
export const LEASE_MAX_MS = 40 * 60_000;
export const leaseRequestSchema = z.object({
  number: numberSchema,
  purpose: leasePurposeSchema,
  /** How long the number stays reachable once ready; at most LEASE_MAX_MS. */
  ttlMs: z.number().int().min(60_000).max(LEASE_MAX_MS).optional()
}).strict();
export const leaseSchema = z.object({
  id: z.string().uuid(),
  number: numberSchema,
  purpose: z.enum(['registration', 'check', 'retention']),
  profileId: profileIdSchema,
  state: leaseStateSchema,
  /** Why the lease failed, or what it waits for, without numbers. */
  detail: z.string().max(300).nullable(),
  createdAt: z.string().datetime(),
  readyAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  /** A WhatsApp code arrived for this lease and waits to be collected (GET /leases/:id/code). */
  codeWaiting: z.boolean()
}).strict();
export type Lease = z.infer<typeof leaseSchema>;

/** The WhatsApp verification code that reached the lease's number, handed out once. */
export const leaseCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/).nullable(),
  receivedAt: z.string().datetime().nullable(),
  /** The code was already handed out. */
  collected: z.boolean()
}).strict();
export type LeaseCode = z.infer<typeof leaseCodeSchema>;

// ---- Messages, calls, events --------------------------------------------------------------------

export const messageSchema = z.object({
  id: z.string().uuid(),
  profileId: profileIdSchema.nullable(),
  /** As the SMS names its sender: a number (digits) or a name such as "WhatsApp". */
  sender: z.string().max(32),
  /** WhatsApp codes are masked (•••-•••). */
  body: z.string().max(2000),
  kind: z.enum(['whatsapp-code', 'carrier', 'other']),
  /** The network's timestamp, then when the modem gave it to the sidecar. */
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
  'card-missing'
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

// ---- Downloads ----------------------------------------------------------------------------------

/**
 * `activationCode` is the carrier's LPA string (`LPA:1$<SM-DP+>$<matching id>`), from its QR code.
 * It is single-use and treated like a code: never logged or echoed.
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

/** Routes (method + path) → request and response schemas. */
export const routes = {
  hello: { method: 'GET', path: '/hello', response: helloSchema },
  carriers: { method: 'GET', path: '/carriers', response: carrierListSchema },
  putCarrier: { method: 'PUT', path: '/carriers/:id', request: carrierPutSchema, response: carrierRuleSchema },
  deleteCarrier: { method: 'DELETE', path: '/carriers/:id' },
  profiles: { method: 'GET', path: '/profiles', response: profileListSchema },
  patchProfile: { method: 'PATCH', path: '/profiles/:id', request: profilePatchSchema, response: profileSchema },
  deleteProfile: { method: 'POST', path: '/profiles/:id/delete', request: profileDeleteSchema },
  ussd: { method: 'POST', path: '/profiles/:id/ussd', request: ussdRequestSchema, response: ussdResultSchema },
  download: { method: 'POST', path: '/profiles/downloads', request: downloadRequestSchema, response: downloadSchema },
  downloadState: { method: 'GET', path: '/profiles/downloads/:id', response: downloadSchema },
  lease: { method: 'POST', path: '/leases', request: leaseRequestSchema, response: leaseSchema },
  leaseState: { method: 'GET', path: '/leases/:id', response: leaseSchema },
  leaseCode: { method: 'GET', path: '/leases/:id/code', response: leaseCodeSchema },
  releaseLease: { method: 'DELETE', path: '/leases/:id', response: leaseSchema },
  messages: { method: 'GET', path: '/messages', response: z.object({ messages: z.array(messageSchema) }).strict() },
  calls: { method: 'GET', path: '/calls', response: z.object({ calls: z.array(callSchema) }).strict() },
  events: { method: 'GET', path: '/events', response: z.object({ events: z.array(eventSchema) }).strict() },
  runRetention: { method: 'POST', path: '/retention/:id/run', request: retentionRunSchema, response: profileSchema }
} as const;

// ---- Protocol 2: consumers, owned numbers, code leases, sending -----------------------------------
//
// Served under /v2 on every consumer's socket. A request's consumer is the socket it came in on:
// nothing in a request names one. Protocol 1 (the routes above) stays on sockets whose consumer
// has `protocol1` (an admin), with its WhatsApp-shaped leases and messages unchanged.

export const TELEPHONY_PROTOCOL_2 = 2;
export const V2_PREFIX = '/v2';

export const consumerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, 'a-z, 0-9 and -, starting with a letter');
/** `admin`: the card, carrier rules, owners and every number. `consumer`: only the numbers it owns. */
export const consumerRoleSchema = z.enum(['admin', 'consumer']);
export type ConsumerRole = z.infer<typeof consumerRoleSchema>;

/**
 * What a code lease waits for. `preset: whatsapp` is WhatsApp's and WhatsApp Business's code (protocol 1's
 * registration lease). Otherwise an SMS counts when its sender is one of `senders` (as the SMS names it, a name or
 * digits; case ignored) and `pattern` finds the code in its text: the named group `code`, else the first group,
 * else the whole match. Without a pattern, a code is 4 to 8 digits, optionally split once by a dash or a space.
 * Without senders, any sender counts.
 */
export const codeExpectSchema = z.object({
  preset: z.enum(['whatsapp']).optional(),
  senders: z.array(z.string().trim().min(1).max(32)).min(1).max(10).optional(),
  pattern: z.string().min(1).max(200).refine(compiles, 'Not a valid regular expression.').optional()
}).strict()
  .refine((e) => e.preset !== undefined || e.senders !== undefined || e.pattern !== undefined, 'Name a preset, senders or a pattern.')
  .refine((e) => e.preset === undefined || (e.senders === undefined && e.pattern === undefined), 'A preset stands alone.');
export type CodeExpect = z.infer<typeof codeExpectSchema>;

/** A code as protocol 2 hands it out: letters or digits, separators removed. */
export const codeV2Schema = z.string().regex(/^[A-Za-z0-9]{4,12}$/);

export const leaseRequestV2Schema = z.object({
  number: numberSchema,
  /** A label for the journal and the queue, such as "bank sign-up". */
  purpose: z.string().trim().min(1).max(40),
  /** A code lease: what it waits for. Without it, the lease only makes the number reachable. */
  expect: codeExpectSchema.optional(),
  ttlMs: z.number().int().min(60_000).max(LEASE_MAX_MS).optional()
}).strict();
export const leaseV2Schema = z.object({
  id: z.string().uuid(),
  number: numberSchema,
  purpose: z.string().max(40),
  profileId: profileIdSchema,
  state: leaseStateSchema,
  detail: z.string().max(300).nullable(),
  createdAt: z.string().datetime(),
  readyAt: z.string().datetime().nullable(),
  expiresAt: z.string().datetime().nullable(),
  expectsCode: z.boolean(),
  codeWaiting: z.boolean()
}).strict();
export type LeaseV2 = z.infer<typeof leaseV2Schema>;
export const leaseCodeV2Schema = z.object({
  code: codeV2Schema.nullable(),
  receivedAt: z.string().datetime().nullable(),
  collected: z.boolean()
}).strict();
export type LeaseCodeV2 = z.infer<typeof leaseCodeV2Schema>;

/** `code`: an SMS that carried a code (a lease's, a watched one, or a WhatsApp code); its code is masked. */
export const messageV2Schema = messageSchema.extend({ kind: z.enum(['code', 'carrier', 'other']) }).strict();
export type MessageV2 = z.infer<typeof messageV2Schema>;

export const profileV2Schema = profileSchema.extend({
  /** The consumer that owns the number, or null: only admins see and use it. */
  owner: consumerNameSchema.nullable()
}).strict();
export type ProfileV2 = z.infer<typeof profileV2Schema>;
export const profileListV2Schema = z.object({ profiles: z.array(profileV2Schema) }).strict();
export const profilePatchV2Schema = profilePatchSchema.extend({ owner: consumerNameSchema.nullable().optional() }).strict();

export const helloV2Schema = helloSchema.extend({
  holder: z.enum(['registration', 'check', 'send', 'retention', 'download', 'home']).nullable(),
  consumer: z.object({ name: consumerNameSchema, role: consumerRoleSchema })
});
export type HelloV2 = z.infer<typeof helloV2Schema>;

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

export const routesV2 = {
  hello: { method: 'GET', path: '/v2/hello', response: helloV2Schema },
  carriers: { method: 'GET', path: '/v2/carriers', response: carrierListSchema },
  putCarrier: { method: 'PUT', path: '/v2/carriers/:id', request: carrierPutSchema, response: carrierRuleSchema, admin: true },
  deleteCarrier: { method: 'DELETE', path: '/v2/carriers/:id', admin: true },
  profiles: { method: 'GET', path: '/v2/profiles', response: profileListV2Schema },
  patchProfile: { method: 'PATCH', path: '/v2/profiles/:id', request: profilePatchV2Schema, response: profileV2Schema, admin: true },
  deleteProfile: { method: 'POST', path: '/v2/profiles/:id/delete', request: profileDeleteSchema, admin: true },
  ussd: { method: 'POST', path: '/v2/profiles/:id/ussd', request: ussdRequestSchema, response: ussdResultSchema, admin: true },
  download: { method: 'POST', path: '/v2/profiles/downloads', request: downloadRequestSchema, response: downloadSchema, admin: true },
  downloadState: { method: 'GET', path: '/v2/profiles/downloads/:id', response: downloadSchema, admin: true },
  lease: { method: 'POST', path: '/v2/leases', request: leaseRequestV2Schema, response: leaseV2Schema },
  leaseState: { method: 'GET', path: '/v2/leases/:id', response: leaseV2Schema },
  leaseCode: { method: 'GET', path: '/v2/leases/:id/code', response: leaseCodeV2Schema },
  releaseLease: { method: 'DELETE', path: '/v2/leases/:id', response: leaseV2Schema },
  messages: { method: 'GET', path: '/v2/messages', response: z.object({ messages: z.array(messageV2Schema) }).strict() },
  send: { method: 'POST', path: '/v2/outbox', request: outboxRequestSchema, response: outboxSchema },
  sendState: { method: 'GET', path: '/v2/outbox/:id', response: outboxSchema },
  calls: { method: 'GET', path: '/v2/calls', response: z.object({ calls: z.array(callSchema) }).strict() },
  events: { method: 'GET', path: '/v2/events', response: z.object({ events: z.array(eventSchema) }).strict() },
  runRetention: { method: 'POST', path: '/v2/retention/:id/run', request: retentionRunSchema, response: profileV2Schema, admin: true }
} as const;

// ---- Shared helpers -----------------------------------------------------------------------------

/** Digits of 8 or more joined by short runs of separators (spaces, NBSP, bidi marks, dashes). */
const NUMBER_PATTERN = /[+‪-‮⁦-⁩]*\d(?:[\W_]{0,3}\d){7,}[‪-‮⁦-⁩]*/g;

/** For logs and journals: hides anything that looks like a phone number. Codes are never logged at all. */
export function redactNumbers(text: string): string {
  return text.replace(NUMBER_PATTERN, '<number>');
}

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
