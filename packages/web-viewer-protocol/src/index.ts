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
export const displayViewportSchema = z.object({
  width: z.number().int().min(240).max(3840),
  height: z.number().int().min(160).max(2160),
  layout: layoutSchema
}).strict();
export type DisplayViewport = z.infer<typeof displayViewportSchema>;

export const epochSchema = z.number().int().nonnegative();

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
  key: z.string().max(64).optional(),
  code: z.string().max(64).optional(),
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

export const compactHealthSchema = z.object({
  state: z.enum(['loading', 'ready', 'unavailable']),
  chatOpen: z.boolean(),
  backAvailable: z.boolean().optional(),
  navAvailable: z.boolean()
}).strict();
export type CompactHealth = z.infer<typeof compactHealthSchema>;

export const filesStatusSchema = z.object({
  chooser: z.object({ id: z.string(), viewerId: z.string(), multiple: z.boolean(), accept: z.string() }).strict().nullable(),
  downloads: z.array(z.object({ id: z.string(), viewerId: z.string(), name: z.string(), bytes: z.number().int().nonnegative(),
    ready: z.boolean() }).strict()),
  error: z.string().nullable()
}).strict();

/** A live compatibility check of the linked account's own viewer, run by the engine. */
export const checkParamsSchema = z.object({
  phone: z.string().regex(/^\d{6,15}$/),
  checkIdleProbes: z.boolean(),
  groupName: z.string().min(1).max(256).optional(),
  /** SHA-256 of the private-probe code the core will accept results from. */
  probeCodeSha256: z.string().regex(/^[0-9a-f]{64}$/).optional()
}).strict();
export const checkResultSchema = z.object({
  build: z.string().nullable(),
  status: z.enum(['passed', 'failed', 'unavailable', 'busy']),
  detail: z.string().max(4096),
  languages: z.array(z.string().max(16)).max(16).optional(),
  probeCodeSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  probeReport: z.unknown().optional()
}).strict();
export type CheckResult = z.infer<typeof checkResultSchema>;

/** Commands from the core. Each gets exactly one response with the same `id`. */
export const commandSchemas = {
  /** Open WhatsApp Web in the browser the runtime launched, at this display size. */
  open: z.object({ viewport: displayViewportSchema }).strict(),
  close: z.object({}).strict(),
  reload: z.object({}).strict(),
  viewport: z.object({ viewport: displayViewportSchema }).strict(),
  /** A new control epoch. Held buttons and touches are released before this answers. */
  control: z.object({ epoch: epochSchema, controlled: z.boolean() }).strict(),
  input: z.object({ epoch: epochSchema, input: inputSchema }).strict(),
  action: z.object({ epoch: epochSchema, action: actionSchema }).strict(),
  permissions: z.object({ granted: z.array(permissionSchema).max(6) }).strict(),
  files: z.object({ epoch: epochSchema, step: z.enum(['finish', 'cancel']), requestId: z.string().uuid() }).strict(),
  /** The window region a display share captures. */
  region: z.object({}).strict(),
  /** The account the open page is logged in as, or null. */
  account: z.object({}).strict(),
  check: checkParamsSchema,
  /** The core's answer to an `account` event during a check: does this account belong to the profile? */
  accountDecision: z.object({ wid: z.string().max(256), matches: z.boolean() }).strict()
} as const;
export type CommandName = keyof typeof commandSchemas;
export type CommandParams<N extends CommandName> = z.infer<(typeof commandSchemas)[N]>;

export const resultSchemas = {
  open: z.object({ url: z.string().max(4096) }).strict(),
  close: z.object({}).strict(),
  reload: z.object({}).strict(),
  viewport: z.object({ deviceScaleFactor: z.number().positive(), width: z.number().int(), height: z.number().int() }).strict(),
  control: z.object({ released: z.literal(true) }).strict(),
  input: z.object({ accepted: z.boolean(), text: z.string().max(65536).optional() }).strict(),
  action: z.unknown(),
  permissions: z.object({}).strict(),
  files: z.object({ accepted: z.literal(true) }).strict(),
  region: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
  account: z.object({ wid: z.string().max(256).nullable() }).strict(),
  check: checkResultSchema,
  accountDecision: z.object({}).strict()
} as const satisfies Record<CommandName, z.ZodTypeAny>;

/** Events from the engine, never answered. */
export const eventSchemas = {
  /** One screencast frame, JPEG in base64; only the latest is queued. */
  frame: z.object({ data: z.string().max(WEB_VIEWER_MAX_MESSAGE_BYTES), width: z.number().int().positive(),
    height: z.number().int().positive() }).strict(),
  state: z.object({ url: z.string().max(4096).nullable(), failed: z.string().max(512).optional() }).strict(),
  layout: compactHealthSchema,
  files: filesStatusSchema,
  clipboard: z.object({ text: z.string().max(65536) }).strict(),
  link: z.object({ url: z.string().url().max(2048) }).strict(),
  location: z.object({ id: z.string().uuid() }).strict(),
  notification: z.object({ action: z.enum(['show', 'close']), id: z.string().max(64) }).strict(),
  displayReset: z.object({}).strict(),
  account: z.object({ wid: z.string().max(256) }).strict(),
  checkProgress: z.object({ stage: z.string().max(64), detail: z.string().max(512).optional() }).strict()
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
export const helloSchema = z.object({
  protocol: z.number().int().positive(),
  protocols: z.array(z.number().int().positive()).optional(),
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
