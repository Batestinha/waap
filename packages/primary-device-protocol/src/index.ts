/**
 * The protocol between the operator console (core) and the primary-device sidecar
 * (`ops/primary-device`): the Android device on which WABP's WhatsApp accounts are registered.
 *
 * Transport: HTTP/1.1 with JSON bodies over a Unix socket that only the console mounts.
 * Numbers are E.164 digits without "+". Codes, PINs and numbers never appear in a URL path
 * that is logged by either side: paths carry the number only for the console's own requests,
 * and both sides redact digits in logs.
 *
 * Who decides what: the core decides which accounts exist, when to link or relink, and what
 * to tell people. The sidecar only performs device steps, and refuses any step that would act
 * on an account other than the one named.
 */
import { z } from 'zod';

export const PRIMARY_DEVICE_PROTOCOL = 1;
export const SUPPORTED_PRIMARY_DEVICE_PROTOCOLS = [1] as const;
/** The socket inside the shared volume. */
export const PRIMARY_DEVICE_SOCKET_NAME = 'primary-device.sock';

export const numberSchema = z.string().regex(/^[1-9]\d{6,14}$/, 'E.164 digits without +');
export const displayNameSchema = z.string().trim().min(1).max(25);
export const linkCodeSchema = z.string().transform((v) => v.replace(/[-\s]/g, '').toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{8}$/));
export const verificationCodeSchema = z.string().transform((v) => v.replace(/[-\s]/g, '')).pipe(z.string().regex(/^\d{6}$/));
export const pinSchema = z.string().regex(/^\d{6}$/);

/** The app that holds a slot's account: WhatsApp (`com.whatsapp`) or WhatsApp Business (`com.whatsapp.w4b`). */
export const appSchema = z.enum(['whatsapp', 'business']);
export type App = z.infer<typeof appSchema>;
/** The letter of the app in a slot key. */
export const APP_KEY_LETTER: Record<App, 'a' | 'b'> = { whatsapp: 'a', business: 'b' };

export const slotKeySchema = z.string().regex(/^u\d{1,3}[ab][12]$/);
export const slotSchema = z.object({
  /**
   * `u<android user><app><account index>`: `a` for WhatsApp, `b` for WhatsApp Business. Each app
   * holds two accounts, and each Android user has its own copy of each app.
   */
  key: slotKeySchema,
  androidUser: z.number().int().nonnegative(),
  /** Absent from sidecars before WhatsApp Business: they had WhatsApp slots only. */
  app: appSchema.default('whatsapp'),
  index: z.union([z.literal(1), z.literal(2)]),
  number: numberSchema.nullable(),
  profileName: z.string().nullable(),
  /** registered: WhatsApp on the device holds this account. registering: a job owns the slot. */
  state: z.enum(['free', 'registering', 'registered', 'logged-out', 'banned', 'unknown']),
  notice: z.object({ kind: z.enum(['warning', 'linked', 'temporary', 'ban']), active: z.boolean(),
    observedAt: z.number().int(), endsAt: z.number().int().optional() }).strict().optional(),
  checkedAt: z.string().datetime().nullable()
}).strict();
export type Slot = z.infer<typeof slotSchema>;

const HOLDING_ORDER: ReadonlyArray<Slot['state']> = ['registered', 'registering', 'unknown', 'logged-out', 'banned'];

/**
 * The slot that holds `number`. After a move (to the other app, or another Android user) the
 * number is recorded twice: registered where it went, logged out where it was. The registered
 * slot wins, then one being registered.
 */
export function slotHolding<S extends Pick<Slot, 'number' | 'state'>>(slots: readonly S[], number: string): S | undefined {
  return slots
    .filter((s) => s.number === number && HOLDING_ORDER.includes(s.state))
    .sort((a, b) => HOLDING_ORDER.indexOf(a.state) - HOLDING_ORDER.indexOf(b.state))[0];
}

/** Whether a free slot can take a new account: index 2 only beside a registered index 1 of the same app. */
export function slotTakesAccount(slots: readonly Slot[], slot: Slot): boolean {
  if (slot.state !== 'free') return false;
  return slot.index === 1 || slots.some((s) => s.androidUser === slot.androidUser && s.app === slot.app && s.key !== slot.key && s.state === 'registered');
}

/**
 * The kinds of Android user, which differ in how they run (docs/primary-device-pool.md): the owner (user 0) and
 * its work profile start with Android and need no switch to open an app; a clone profile runs beside its parent
 * too (whether it starts with Android is not verified yet); a secondary user is started by the service and must
 * be in front once to open its apps. `other`: a kind this list does not know.
 */
export const androidUserKindSchema = z.enum(['owner', 'work-profile', 'clone-profile', 'secondary', 'other']);
export type AndroidUserKind = z.infer<typeof androidUserKindSchema>;

/**
 * The kind of an Android user from a `pm list users` line's flags (UserInfo{<id>:<name>:<hex flags>}): 0x1000 a
 * profile, 0x20 a managed (work) profile, 0x400 a full user, 0x800 the system user. Live 12-06: owner c13, work
 * profile 1030, secondary 400. On Android 13 a profile that is not managed is a clone profile.
 */
export function androidUserKind(id: number, flags: number): AndroidUserKind {
  if (id === 0) return 'owner';
  if (flags & 0x1000) return flags & 0x20 ? 'work-profile' : 'clone-profile';
  if (flags & 0x400) return 'secondary';
  return 'other';
}

export const helloSchema = z.object({
  protocols: z.array(z.number().int()),
  revision: z.string(),
  device: z.object({
    reachable: z.boolean(),
    booted: z.boolean(),
    androidUsers: z.array(z.object({
      id: z.number().int(),
      running: z.boolean(),
      /** What kind of Android user it is (androidUserKindSchema). Absent from sidecars before 12-07. */
      kind: androidUserKindSchema.optional(),
      /** The WhatsApp apps installed for this user. Absent from sidecars before 12-07. */
      apps: z.array(appSchema).max(2).optional()
    }).strict()),
    whatsappVersion: z.string().nullable(),
    /** WhatsApp Business, when installed. Absent from sidecars before Business support. */
    businessVersion: z.string().nullable().optional()
  }).strict(),
  busy: z.boolean(),
  /**
   * Who holds the device: one of the sidecar's own steps (`journey`), the viewport bringing an account to the front
   * (`viewport-show`), or a person in the viewport (`viewport-control`). Absent from sidecars before 12-06.
   */
  holder: z.enum(['journey', 'viewport-show', 'viewport-control']).nullable().optional(),
  /**
   * What this sidecar can do beyond protocol 1, e.g. `verify-by-sms` (registrationRequestSchema.verifyBy). Absent from
   * sidecars before 12-07. A core that does not know a feature ignores it; send a request field only when it is listed.
   */
  features: z.array(z.string().max(40)).max(32).optional()
}).strict();
export type Hello = z.infer<typeof helloSchema>;
/** The sidecar takes WhatsApp's "Verify another way" → SMS when a registration asks for it (verifyBy: 'sms'). */
export const VERIFY_BY_SMS_FEATURE = 'verify-by-sms';

export const inventorySchema = z.object({ slots: z.array(slotSchema) }).strict();
export type Inventory = z.infer<typeof inventorySchema>;

export const linkedDeviceSchema = z.object({ name: z.string(), status: z.string() }).strict();
export const linkedDevicesSchema = z.object({
  number: numberSchema,
  devices: z.array(linkedDeviceSchema)
}).strict();
export type LinkedDevices = z.infer<typeof linkedDevicesSchema>;

/** Enter a pairing code that a provider of `number` requested. */
export const linkCodeRequestSchema = z.object({ number: numberSchema, code: linkCodeSchema }).strict();
export const linkCodeResultSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('entered'), linkedDevices: z.number().int().nonnegative() }).strict(),
  z.object({
    result: z.literal('refused'),
    /**
     * not-held: no slot holds the number. identity: the device shows another account.
     * blocked: WhatsApp refused to link now (e.g. a restriction); retry later.
     * ui: an unexpected screen; `message` says which.
     */
    reason: z.enum(['not-held', 'identity', 'blocked', 'ui', 'busy']),
    message: z.string()
  }).strict()
]);
export type LinkCodeResult = z.infer<typeof linkCodeResultSchema>;

export const registrationStateSchema = z.enum([
  'starting',
  'code-required',
  'pin-required',
  'finishing',
  'registered',
  'failed',
  'canceled'
]);
export const codeChannelSchema = z.enum(['whatsapp-other-device', 'sms', 'voice', 'unknown']);
export const registrationSchema = z.object({
  id: z.string().uuid(),
  number: numberSchema,
  slot: slotKeySchema,
  state: registrationStateSchema,
  /** Where WhatsApp sent the 6-digit code, when it said. */
  channel: codeChannelSchema.nullable(),
  /** WhatsApp's own wording for the destination, e.g. a device model. Never a number. */
  destination: z.string().nullable(),
  /** Set when the sidecar reads the code itself (the number sits on another slot here). */
  automatic: z.boolean(),
  error: z.string().nullable(),
  updatedAt: z.string().datetime()
}).strict();
export type Registration = z.infer<typeof registrationSchema>;

export const registrationRequestSchema = z.object({
  number: numberSchema,
  displayName: displayNameSchema,
  /**
   * Optional: the slot to use; otherwise the first free one, a WhatsApp Business slot before a
   * WhatsApp one. A registered number moves to the requested slot: WhatsApp logs it out of the
   * slot that held it, and the sidecar reads the code where WhatsApp shows it there.
   */
  slot: slotKeySchema.optional(),
  /** Optional, without `slot`: the app to register in when it has a free slot. */
  app: appSchema.optional(),
  /**
   * Optional: the number's SIM is ready to receive WhatsApp's SMS (Dovecote, the phone-number platform, holds it), so a
   * screen that offers a missed call or another device should take the SMS instead. Send only to a sidecar whose hello
   * lists VERIFY_BY_SMS_FEATURE: older ones refuse the field.
   */
  verifyBy: z.literal('sms').optional()
}).strict();
export const registrationCodeSchema = z.object({ code: verificationCodeSchema }).strict();
export const registrationPinSchema = z.object({ pin: pinSchema }).strict();

export const errorSchema = z.object({ error: z.string(), message: z.string() }).strict();

// ---- The viewport: the device's display, for the console's viewer ---------------------------------

/**
 * The display of the primary device, shown in the console instead of WhatsApp Web. The host
 * captures it from Waydroid's Wayland compositor and feeds touches and keys back in
 * (`ops/primary-device/host/viewport`); the sidecar relays both and decides when they may flow.
 *
 * A session shows one account: the sidecar brings that account to the front and proves it on its
 * profile page before the first frame. While any other device step runs, frames stop (`busy`), and
 * the account is proved again before they resume. Input needs control, which holds the device: other
 * steps wait until control ends or lapses after VIEWPORT_CONTROL_IDLE_MS without input.
 *
 * Where the host can resize the display (`resizable`), the viewer asks for a size and a density
 * (`POST /viewport/sessions/:id/display`) and Android lays WhatsApp out for it, as WhatsApp Web
 * reflows in a browser window. The device's own steps (and the proof above) always run at the
 * display's own size and density; the sidecar puts the viewer's back once they end.
 *
 * Absent from sidecars before the viewport (`GET /viewport` answers 404 there), so the console
 * keeps the WhatsApp Web viewer for them.
 */
export const VIEWPORT_CONTROL_IDLE_MS = 3 * 60 * 1000;
export const viewportStateSchema = z.enum(['showing', 'shown', 'busy', 'failed', 'closed']);
export type ViewportState = z.infer<typeof viewportStateSchema>;
export const viewportSessionSchema = z.object({
  id: z.string().uuid(),
  slot: slotKeySchema,
  state: viewportStateSchema,
  control: z.boolean(),
  /** Why the session is busy or failed, without numbers. */
  detail: z.string().nullable()
}).strict();
export type ViewportSession = z.infer<typeof viewportSessionSchema>;
export const viewportStatusSchema = z.object({
  /** The host's bridge answers and the display has a size. */
  available: z.boolean(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  /** Touches and keys reach the display (the Weston module is loaded). */
  input: z.boolean(),
  /** The display can change its size for the viewer (the host's resizable Weston backend runs). */
  resizable: z.boolean().default(false),
  video: z.boolean().optional(),
  files: z.boolean().optional(),
  navigation: z.boolean().optional(),
  navigationPanels: z.boolean().optional(),
  /** Android's fixed density in dpi, when requested and available. */
  density: z.number().int().positive().optional(),
  session: viewportSessionSchema.nullable()
});
// Not strict: the sidecar and the core are released apart, so a field a newer sidecar adds to its status
// must not make an older core lose the display (as the hello's strict schema would).
// The host's backup job (ops/primary-device/host/wabp-primary-backup) waits while `session.control` is
// true: keep the name `control` for "an operator holds control now", nowhere else in this answer.
export type ViewportStatus = z.infer<typeof viewportStatusSchema>;
export const viewportFileListSchema = z.array(z.object({ id: z.string().uuid(), name: z.string().min(1).max(150) })).max(10);
export const viewportOpenRequestSchema = z.object({ number: numberSchema }).strict();
export const viewportControlRequestSchema = z.object({ control: z.boolean() }).strict();
export const viewportChatPanelSchema = z.enum(['chat', 'info', 'search', 'media', 'starred', 'privacy', 'security', 'report', 'lock']);
export type ViewportChatPanel = z.infer<typeof viewportChatPanelSchema>;
export const viewportChatTargetSchema = z.object({
  chatId: z.string().regex(/^[1-9]\d{0,29}(?:-[1-9]\d{0,19})?@g\.us$|^[1-9]\d{0,29}@lid$|^[1-9]\d{6,14}@(s\.whatsapp\.net|c\.us)$/),
  panel: viewportChatPanelSchema,
  title: z.string().trim().min(1).max(256).optional()
}).strict();
export type ViewportChatTarget = z.infer<typeof viewportChatTargetSchema>;
export const viewportChatRequestSchema = z.union([z.object({ phone: numberSchema }).strict(), viewportChatTargetSchema]);
export const viewportChatResultSchema = z.object({ reached: viewportChatPanelSchema }).strict();
/**
 * The display a viewer asks for, in device pixels, with the density Android lays out at (dpi; at
 * 160 one Android dp is one pixel). The bounds keep a frame, its capture and Android's display small
 * enough for the host; the host's own limits are wider.
 */
export const VIEWPORT_DISPLAY_LIMITS = { minSide: 320, maxSide: 2560, maxPixels: 2_304_000, minDensity: 120, maxDensity: 640 } as const;
export const viewportDisplayRequestSchema = z.object({
  width: z.number().int().min(VIEWPORT_DISPLAY_LIMITS.minSide).max(VIEWPORT_DISPLAY_LIMITS.maxSide),
  height: z.number().int().min(VIEWPORT_DISPLAY_LIMITS.minSide).max(VIEWPORT_DISPLAY_LIMITS.maxSide),
  density: z.number().int().min(VIEWPORT_DISPLAY_LIMITS.minDensity).max(VIEWPORT_DISPLAY_LIMITS.maxDensity)
}).strict().refine((display) => display.width * display.height <= VIEWPORT_DISPLAY_LIMITS.maxPixels, {
  message: 'The display has too many pixels.', path: ['width']
});
export type ViewportDisplayRequest = z.infer<typeof viewportDisplayRequestSchema>;
const fraction = z.number().finite().min(0).max(1);
/**
 * One input event. Points are fractions of the display (0..1). `key` takes Linux evdev codes;
 * `text` is typed as keys when every character is on a US keyboard, otherwise pasted through the
 * display's clipboard; `scroll` is a short swipe of `steps` notches (negative: up); `release`
 * lifts every touch and key.
 */
export const viewportInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('touch'), action: z.enum(['down', 'move', 'up']), x: fraction, y: fraction }).strict(),
  z.object({ kind: z.literal('key'), code: z.number().int().min(1).max(248), pressed: z.boolean() }).strict(),
  z.object({ kind: z.literal('text'), text: z.string().min(1).max(20_000) }).strict(),
  z.object({ kind: z.literal('scroll'), x: fraction, y: fraction, steps: z.number().int().min(-10).max(10) }).strict(),
  z.object({ kind: z.literal('release') }).strict()
]);
export type ViewportInput = z.infer<typeof viewportInputSchema>;
/**
 * Keys the viewport passes on: the typing and editing keys of a keyboard (Esc to F12, the keypad,
 * arrows, Home/End, Page Up/Down, Insert, Delete) and Back. Meta, Home page, Search, Power and the
 * media keys would leave WhatsApp or sleep the device, so they are dropped.
 */
export function viewportKeyAllowed(code: number): boolean {
  return (code >= 1 && code <= 88) || (code >= 96 && code <= 111) || code === 158;
}
export const viewportInputRequestSchema = z.object({ events: z.array(viewportInputSchema).min(1).max(32) }).strict();
export const viewportInputResultSchema = z.object({ accepted: z.boolean() }).strict();

/**
 * `GET /viewport/sessions/:id/stream` answers with binary messages until the session ends:
 * u32 little-endian length of what follows, one type byte, then the payload.
 */
export const VIEWPORT_STREAM_TYPE = 'application/vnd.wabp.viewport';
export const VIEWPORT_MESSAGE = {
  /** u32 sequence, u16 width, u16 height, then one JPEG. */
  frame: 0x46,
  /** UTF-8 text Android copied; sent only while this session has control. */
  clipboard: 0x43,
  /** UTF-8 web link selected in the Android app while in control. */
  link: 0x4c,
  /** JSON: the session (viewportSessionSchema), whenever it changes. */
  session: 0x53
} as const;
export const VIEWPORT_MAX_MESSAGE = 8 * 1024 * 1024;

/** Splits a viewport stream into messages. */
export class ViewportStreamReader {
  private buffer: Buffer = Buffer.alloc(0);
  constructor(private readonly receive: (type: number, payload: Buffer) => void) {}
  push(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 5) {
      const length = this.buffer.readUInt32LE(0);
      if (length < 1 || length > VIEWPORT_MAX_MESSAGE) throw new Error('Viewport message has an invalid length.');
      if (this.buffer.length < 4 + length) break;
      const type = this.buffer[4]!;
      const payload = this.buffer.subarray(5, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      this.receive(type, payload);
    }
  }
}

export function encodeViewportMessage(type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32LE(1 + payload.length, 0);
  header[4] = type;
  return Buffer.concat([header, payload]);
}

/** Routes (method + path) → request and response schemas. */
export const routes = {
  hello: { method: 'GET', path: '/hello', response: helloSchema },
  inventory: { method: 'GET', path: '/inventory', response: inventorySchema },
  verifyInventory: { method: 'POST', path: '/inventory/verify', response: inventorySchema },
  linkCode: { method: 'POST', path: '/link-code', request: linkCodeRequestSchema, response: linkCodeResultSchema },
  linkedDevices: { method: 'POST', path: '/linked-devices', request: z.object({ number: numberSchema }).strict(), response: linkedDevicesSchema },
  register: { method: 'POST', path: '/registrations', request: registrationRequestSchema, response: registrationSchema },
  registration: { method: 'GET', path: '/registrations/:id', response: registrationSchema },
  registrationCode: { method: 'POST', path: '/registrations/:id/code', request: registrationCodeSchema, response: registrationSchema },
  registrationPin: { method: 'POST', path: '/registrations/:id/pin', request: registrationPinSchema, response: registrationSchema },
  cancelRegistration: { method: 'POST', path: '/registrations/:id/cancel', response: registrationSchema },
  viewport: { method: 'GET', path: '/viewport', response: viewportStatusSchema },
  openViewport: { method: 'POST', path: '/viewport/sessions', request: viewportOpenRequestSchema, response: viewportSessionSchema },
  viewportSession: { method: 'GET', path: '/viewport/sessions/:id', response: viewportSessionSchema },
  viewportControl: { method: 'POST', path: '/viewport/sessions/:id/control', request: viewportControlRequestSchema, response: viewportSessionSchema },
  viewportInput: { method: 'POST', path: '/viewport/sessions/:id/input', request: viewportInputRequestSchema, response: viewportInputResultSchema },
  viewportDisplay: { method: 'POST', path: '/viewport/sessions/:id/display', request: viewportDisplayRequestSchema, response: viewportSessionSchema },
  closeViewport: { method: 'DELETE', path: '/viewport/sessions/:id', response: viewportSessionSchema }
  // GET /viewport/sessions/:id/stream: binary, see VIEWPORT_MESSAGE.
} as const;

/**
 * ITU-T E.164 country calling codes in use. The set is prefix-free, so a number's code is the
 * one member that prefixes it. WhatsApp's registration form takes code and national number apart.
 */
const CALLING_CODES = new Set<string>([
  '1', '7', '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86',
  '90', '91', '92', '93', '94', '95', '98', '211', '212', '213', '216', '218',
  ...range(220, 258), ...range(260, 269), '290', '291', '297', '298', '299', ...range(350, 359),
  ...range(370, 378), '380', '381', '382', '383', '385', '386', '387', '389', '420', '421', '423',
  ...range(500, 509), ...range(590, 599), '670', ...range(672, 683), ...range(685, 692),
  '800', '808', '850', '852', '853', '855', '856', '870', '878', '880', '881', '882', '883', '886', '888',
  ...range(960, 968), ...range(970, 977), '979', ...range(992, 996), '998'
]);

function range(from: number, to: number): string[] {
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(String(n));
  return out;
}

export function splitCallingCode(number: string): { countryCode: string; nationalNumber: string } | null {
  const digits = numberSchema.safeParse(number);
  if (!digits.success) return null;
  for (const length of [1, 2, 3]) {
    const code = number.slice(0, length);
    if (CALLING_CODES.has(code)) {
      const nationalNumber = number.slice(length);
      return nationalNumber.length >= 4 ? { countryCode: code, nationalNumber } : null;
    }
  }
  return null;
}

/** Digits of 8 or more joined by short runs of separators (spaces, NBSP, bidi marks, dashes). */
const NUMBER_PATTERN = /[+‪-‮⁦-⁩]*\d(?:[\W_]{0,3}\d){7,}[‪-‮⁦-⁩]*/g;

/** For logs and journals: hides anything that looks like a phone number. Codes are never logged at all. */
export function redactNumbers(text: string): string {
  return text.replace(NUMBER_PATTERN, '<number>');
}

export function digitsOf(text: string): string {
  return text.replace(/\D/g, '');
}
