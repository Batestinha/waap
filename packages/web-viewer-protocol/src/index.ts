import { z } from 'zod';

/**
 * The WhatsApp Web viewer protocol between the console (core) and the engine that drives
 * Chromium next to it, in the viewer sidecar.
 *
 * Protocol 1: the runtime hands the console a raw Chrome DevTools pipe and the console drives
 * the page itself. Protocol 2: the runtime hosts the engine and speaks the messages below over
 * the same per-browser channel. Both sides accept the current and the previous protocol.
 *
 * The core keeps every decision about people and accounts: who controls the viewer, settings,
 * audit, the account a profile must belong to, media rollout and TURN. The engine keeps every
 * page effect. Each effect that comes from a viewer carries the control epoch it was issued
 * under, and the engine refuses it if control changed since.
 */
export const WEB_VIEWER_PROTOCOL = 2;
export const SUPPORTED_WEB_VIEWER_PROTOCOLS = [1, 2] as const;
export const WEB_VIEWER_ORIGIN = 'https://web.whatsapp.com';
/** One framed message on the channel; frames are the largest. */
export const WEB_VIEWER_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
/** Messages are UTF-8 JSON, each followed by one NUL byte, like Chromium's own pipe. */
export const WEB_VIEWER_MESSAGE_DELIMITER = '\0';

export const layoutSchema = z.enum(['auto', 'phone', 'desktop']);
/** A display size; parts left out keep their current value. */
export const viewportPatchSchema = z.object({
  width: z.number().int().min(1).max(8192).optional(),
  height: z.number().int().min(1).max(8192).optional(),
  layout: layoutSchema.optional()
}).strict();
export type ViewportPatch = z.infer<typeof viewportPatchSchema>;

export const epochSchema = z.number().int().nonnegative();
/** An opaque viewer key chosen by the core. The engine only compares it. */
export const viewerKeySchema = z.string().min(1).max(128);

const point = { x: z.number().finite(), y: z.number().finite() };
export const inputSchema = z.object({
  kind: z.enum(['touch', 'mouse', 'wheel', 'key', 'insertText', 'copySelection', 'compactNav', 'compactBack']),
  type: z.string().trim().max(32).optional(),
  elapsed: z.number().finite().min(0).max(3600000).optional(),
  samples: z.array(z.object({ ...point, elapsed: z.number().finite().min(0).max(3600000) }).strict()).max(2).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(['left', 'middle', 'right', 'none']).optional(),
  buttons: z.number().int().min(0).max(31).optional(),
  clickCount: z.number().int().min(0).max(3).optional(),
  deltaX: z.number().finite().optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().max(256).optional(),
  code: z.string().max(256).optional(),
  text: z.string().max(2000).optional(),
  modifiers: z.number().int().min(0).max(15).optional()
}).strict();
export type ViewerInput = z.infer<typeof inputSchema>;

export const pasteSchema = z.object({ text: z.string().max(65536), html: z.string().max(65536) }).strict();
export const locationPointSchema = z.object({
  latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().nonnegative()
}).strict();
export const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tree') }).strict(),
  z.object({
    action: z.literal('open-chat-panel'),
    chatId: z.string().regex(/^[A-Za-z0-9_-]+@(g\.us|s\.whatsapp\.net|c\.us|lid)$/).max(128),
    expectedWid: z.string().min(1).max(128),
    panel: z.enum(['chat', 'info', 'search', 'media', 'starred', 'privacy', 'security', 'report', 'lock', 'call'])
  }).strict(),
  z.object({ action: z.enum(['focus', 'activate']), id: z.string().uuid() }).strict(),
  z.object({ action: z.literal('copy') }).strict(),
  z.object({ action: z.literal('paste'), ...pasteSchema.shape }).strict(),
  z.object({ action: z.literal('image') }).strict(),
  z.object({ action: z.literal('screenshot') }).strict(),
  z.object({ action: z.literal('location'), id: z.string().uuid(), point: locationPointSchema.nullable() }).strict(),
  z.object({ action: z.literal('drop'), x: z.number().min(0).max(3840), y: z.number().min(0).max(2160) }).strict()
]);
export type ViewerAction = z.infer<typeof actionSchema>;

export const permissionSchema = z.enum([
  'camera', 'microphone', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'display-capture'
]);

export const engineLayoutSchema = z.object({
  compactLayout: z.enum(['desktop', 'loading', 'active', 'unavailable']),
  chatOpen: z.boolean(),
  backAvailable: z.boolean(),
  navAvailable: z.boolean()
}).strict();

export const filesStatusSchema = z.object({
  chooser: z.object({ id: z.string(), viewerId: viewerKeySchema, multiple: z.boolean(), accept: z.string().max(4096) }).strict().nullable(),
  downloads: z.array(z.object({ id: z.string(), viewerId: viewerKeySchema, name: z.string().max(1024), bytes: z.number().int().nonnegative(),
    ready: z.boolean() }).strict()).max(256),
  error: z.string().max(512).nullable()
}).strict();

/** What a compatibility check found. `probeReport` is the private-probe health report, checked by the core. */
export const checkResultSchema = z.object({
  status: z.enum(['passed', 'failed', 'unavailable', 'busy']),
  build: z.string().max(64).nullable(),
  detail: z.string().max(1024),
  languages: z.array(z.string().max(16)).max(8).optional(),
  probeReport: z.unknown().optional(),
  /**
   * sha256 of the private-probe code the engine ran: the runner the core sent, or, from an engine that takes none, of
   * the probe source it was built from. The core counts probe results only when it matches its own.
   */
  probeCode: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * What WhatsApp Web lacks for linking a workspace with a code, when it lacks something. Older cores refuse
   * unknown fields: release the core that knows it before a viewer that sends it.
   */
  linkCodeIssue: z.string().max(300).optional(),
  /**
   * The WhatsApp app the checked account is registered in, as the page reports it: `business` accounts also get the
   * Business tools journey. Older cores refuse unknown fields: release the core that knows it before a viewer that sends it.
   */
  app: z.enum(['business', 'personal']).optional()
}).strict();

/**
 * What linking a workspace found. `linked`: the page logged in with the code and the core
 * confirmed the account; `already-linked`: it was logged in as this account before; `other-account`:
 * it shows an account that is not this profile's; `failed`: no code, or no login in time.
 */
export const linkResultSchema = z.object({
  status: z.enum(['linked', 'already-linked', 'other-account', 'failed']),
  detail: z.string().max(1024)
}).strict();

/** Private-probe page code: the source of one function, its sha256, and where it comes from (`built-in` or a commit). */
export const privateProbeRunnerSchema = z.object({
  source: z.string().min(1).max(2 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.string().min(1).max(64)
}).strict();

/** A path inside the browser's shared files directory, relative to it. */
const sharedPath = z.string().regex(/^[a-z]+\/[0-9a-f-]{36}$/);
const rect = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict();
const empty = z.object({}).strict();

/** Commands from the core. Each gets exactly one response with the same `id`. */
export const commandSchemas = {
  /** Open WhatsApp Web in the browser the runtime launched, at this display size. */
  open: z.object({ viewport: viewportPatchSchema }).strict(),
  close: empty,
  reload: empty,
  viewport: z.object({ viewport: viewportPatchSchema }).strict(),
  /** A new control epoch and its controller. Held buttons and touches are released before this answers. */
  control: z.object({ epoch: epochSchema, controller: viewerKeySchema.nullable() }).strict(),
  input: z.object({ epoch: epochSchema, input: inputSchema }).strict(),
  /** `epoch` is null only for reading the semantic tree, which any viewer may do. */
  action: z.object({ epoch: epochSchema.nullable(), key: viewerKeySchema, action: actionSchema }).strict(),
  forget: z.object({ key: viewerKeySchema }).strict(),
  /** The core stored the bytes in the shared directory; the engine moves them into the chooser. */
  upload: z.object({ viewerId: viewerKeySchema, requestId: z.string().uuid(), filename: z.string().min(1).max(512), path: sharedPath }).strict(),
  finish: z.object({ viewerId: viewerKeySchema, requestId: z.string().uuid(), cancel: z.boolean() }).strict(),
  download: z.object({ viewerId: viewerKeySchema, id: z.string().uuid() }).strict(),
  permissions: z.object({ granted: z.array(permissionSchema).max(6) }).strict(),
  /** The window region a display share captures. */
  region: empty,
  /** The account the open page is logged in as, or null. */
  account: empty,
  /**
   * Only on a browser launched for a check: the live compatibility journeys. The engine asks
   * which account it sees with `accountQuery` and waits for `accountAnswer`; failure evidence
   * lands in the shared directory's `evidence` folder.
   */
  check: z.object({ phone: z.string().regex(/^\d{6,15}$/), checkIdleProbes: z.boolean(), groupName: z.string().min(1).max(100).nullable(),
    /**
     * The private-probe page code the core runs, which the engine runs too, so both count the same code. Sent only
     * to a viewer whose `/hello` lists `PROBE_RUNNER_FEATURE`: older engines refuse unknown fields.
     */
    probes: privateProbeRunnerSchema.optional() }).strict(),
  /**
   * Only on a browser launched for a check, and only to a viewer whose `/hello` lists
   * `LINK_CODE_FEATURE`: link the profile to the account of `phone` with a link code. The engine
   * sends the code as a `linkCode` event; the core has the primary device enter it. A profile
   * already logged in is only checked with `accountQuery`.
   */
  link: z.object({ phone: z.string().regex(/^\d{6,15}$/) }).strict(),
  /** The core's decision on an `accountQuery`: whether the page's account belongs to this profile. */
  accountAnswer: z.object({ query: z.number().int().positive(), matches: z.boolean() }).strict()
} as const;
export type CommandName = keyof typeof commandSchemas;
export type CommandParams<N extends CommandName> = z.infer<(typeof commandSchemas)[N]>;

export const resultSchemas = {
  open: empty,
  close: empty,
  reload: empty,
  viewport: empty,
  control: z.object({ released: z.literal(true) }).strict(),
  input: z.object({ accepted: z.boolean(), text: z.string().max(65536).optional() }).strict(),
  /** A screenshot comes back as `{ png: base64 }`; other actions as JSON. */
  action: z.unknown(),
  forget: empty,
  upload: empty,
  finish: empty,
  /** The file, relative to the shared directory. */
  download: z.object({ name: z.string().max(1024), path: z.string().regex(/^wabp-web-files-[A-Za-z0-9]{6}\/downloads\/[0-9a-f-]{36}$/) }).strict(),
  permissions: empty,
  region: rect,
  account: z.object({ wid: z.string().max(256).nullable() }).strict(),
  check: checkResultSchema,
  link: linkResultSchema,
  accountAnswer: empty
} as const satisfies Record<CommandName, z.ZodTypeAny>;
export type CommandResult<N extends CommandName> = z.infer<(typeof resultSchemas)[N]>;

/** Events from the engine, never answered. */
export const eventSchemas = {
  /** One screencast frame, JPEG in base64; only the latest is queued. */
  frame: z.object({ data: z.string().max(WEB_VIEWER_MAX_MESSAGE_BYTES), width: z.number().int().positive(),
    height: z.number().int().positive() }).strict(),
  /** What the core shows in its status, sent whenever it changes. */
  state: z.object({ url: z.string().max(4096).nullable(), layout: engineLayoutSchema, files: filesStatusSchema.nullable() }).strict(),
  /** The browser is gone; the engine closed. */
  failed: z.object({ message: z.string().max(512) }).strict(),
  /** Something went wrong that the viewer should show, but the browser runs on. */
  error: z.object({ message: z.string().max(512) }).strict(),
  /** A popup replaced the page: earlier frames and location requests no longer apply. */
  surface: empty,
  clipboard: z.object({ text: z.string().max(65536) }).strict(),
  link: z.object({ url: z.string().url().max(2048) }).strict(),
  location: z.object({ id: z.string().uuid() }).strict(),
  displayReset: empty,
  /** During a check: the page is logged in as `wid`. Answered with the `accountAnswer` command. */
  accountQuery: z.object({ query: z.number().int().positive(), wid: z.string().min(1).max(256) }).strict(),
  /** During `link`: the code WhatsApp Web shows for linking with a phone number, for the primary device to enter. */
  linkCode: z.object({ code: z.string().regex(/^[A-Z0-9]{8}$/) }).strict()
} as const;
export type EventName = keyof typeof eventSchemas;
export type EventData<N extends EventName> = z.infer<(typeof eventSchemas)[N]>;

const commandNames = Object.keys(commandSchemas) as [CommandName, ...CommandName[]];
const eventNames = Object.keys(eventSchemas) as [EventName, ...EventName[]];
export const commandMessageSchema = z.object({
  id: z.number().int().positive(), command: z.enum(commandNames), params: z.unknown()
}).strict();
export const responseMessageSchema = z.union([
  z.object({ id: z.number().int().positive(), result: z.unknown() }).strict(),
  z.object({ id: z.number().int().positive(), error: z.object({ message: z.string().max(512), code: z.string().max(64).optional() }).strict() }).strict()
]);
export const eventMessageSchema = z.object({ event: z.enum(eventNames), data: z.unknown() }).strict();

/** The runtime's `GET /hello`. `protocols` is absent on runtimes that speak only protocol 1. */
/** A `/hello` feature: the engine runs the private-probe code the core sends with `check`. */
export const PROBE_RUNNER_FEATURE = 'probe-runner';
/** A `/hello` feature: the engine links a logged-out profile with a link code (the `link` command). */
export const LINK_CODE_FEATURE = 'link-code';

export const helloSchema = z.object({
  protocol: z.number().int().positive(),
  protocols: z.array(z.number().int().positive()).optional(),
  features: z.array(z.string().max(64)).max(32).optional(),
  revision: z.string().min(1).max(64),
  chromium: z.string().regex(/^\d+(\.\d+){3}$/)
}).passthrough();
export type Hello = z.infer<typeof helloSchema>;

/** The protocol both sides speak, or null: the newest one each side supports. */
export function negotiate(hello: Hello, supported: readonly number[] = SUPPORTED_WEB_VIEWER_PROTOCOLS): number | null {
  const offered = hello.protocols ?? [hello.protocol];
  const shared = offered.filter(version => supported.includes(version));
  return shared.length ? Math.max(...shared) : null;
}

export function parseCommand<N extends CommandName>(name: N, params: unknown): CommandParams<N> {
  return commandSchemas[name].parse(params) as CommandParams<N>;
}

export function parseEvent<N extends EventName>(name: N, data: unknown): EventData<N> {
  return eventSchemas[name].parse(data) as EventData<N>;
}

/** Splits a channel byte stream into messages; refuses one that exceeds the limit. */
export class MessageReader {
  private buffer = '';
  constructor(private readonly receive: (message: unknown) => void, private readonly limit = WEB_VIEWER_MAX_MESSAGE_BYTES) {}
  push(chunk: string): void {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf(WEB_VIEWER_MESSAGE_DELIMITER)) !== -1) {
      const text = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      this.receive(JSON.parse(text));
    }
    if (Buffer.byteLength(this.buffer) > this.limit) throw new Error('Viewer message too large.');
  }
}

export function encodeMessage(message: unknown): string {
  return JSON.stringify(message) + WEB_VIEWER_MESSAGE_DELIMITER;
}
