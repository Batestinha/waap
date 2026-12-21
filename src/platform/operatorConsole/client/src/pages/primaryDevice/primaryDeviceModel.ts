import type { Tone } from '../../components/modern';
import { formatWhen } from '../../components/modern';

/** Client copies of the console's primary-device views (primaryDeviceOnboarding.ts, primaryDeviceManagement.ts). */
export const PRIMARY_DEVICE_API = '/api/v1/primary-device';
export const ONBOARDING_BASE = `${PRIMARY_DEVICE_API}/onboarding`;

export type PrimaryDeviceApp = 'whatsapp' | 'business';
export const APP_NAMES: Record<PrimaryDeviceApp, string> = { whatsapp: 'WhatsApp', business: 'WhatsApp Business' };

export type OnboardingState = 'checking' | 'registering' | 'code-required' | 'pin-required' | 'linking' | 'done' | 'failed' | 'canceled';

export interface OnboardingView {
  id: string;
  state: OnboardingState;
  /** Set when the job moves the account to the other WhatsApp app. */
  moveTo?: PrimaryDeviceApp;
  phoneNumber: string;
  displayName: string;
  /** source 'sim': the number's SIM is on this install's eSIM card, which reads the code itself (a person's still counts). */
  code?: { channel: 'whatsapp-other-device' | 'sms' | 'voice' | 'unknown' | null; destination: string | null; source?: 'sim' };
  retryMessage?: string;
  providers: Array<{ providerId: string; state: 'waiting' | 'linking' | 'linked' | 'failed'; detail?: string }>;
  whatsAppSessionId?: string;
  error?: string;
  startedAt?: string;
  updatedAt?: string;
}

export const finished = (state: OnboardingState) => state === 'done' || state === 'failed' || state === 'canceled';

export type SlotState = 'free' | 'registering' | 'registered' | 'logged-out' | 'banned' | 'unknown';

export interface SlotAccount {
  whatsAppAccountId: string;
  whatsAppSessionId: string | null;
  displayName: string;
}

export interface SlotView {
  key: string;
  androidUser: number;
  app: PrimaryDeviceApp;
  index: 1 | 2;
  state: SlotState;
  movedTo?: { androidUser: number; app: PrimaryDeviceApp };
  checkedAt: string | null;
  profileName: string | null;
  phoneNumber: string | null;
  account: SlotAccount | null;
  takesAccount: boolean;
}

export type ActivityKind = 'idle' | 'step' | 'showing' | 'operator' | 'offline' | 'unknown';

/** Client copies of primaryDevicePlacement.ts's views. */
export type AndroidUserKind = 'owner' | 'work-profile' | 'clone-profile' | 'secondary' | 'other' | 'unknown';

/** Whether accounts share an app: one per app, own apps first and then shared, or two per app packed. */
export type AppSharing = 'never' | 'when-full' | 'always';

/** Whether new accounts get an identity of their own (an app's device model and exit): opt-in. */
export type SeparateIdentities = 'never' | 'until-full' | 'always';

export const SEPARATE_IDENTITIES_NAMES: Record<SeparateIdentities, string> = {
  never: 'Never use separate identities',
  'until-full': 'Use separate identities until the pools run out, then without',
  always: 'Always use separate identities'
};

/** An app's identity in the capacity view (primaryDevicePlacement.ts AppIdentityView). */
export interface AppIdentityView {
  choice: 'own' | 'none' | 'keeps';
  device: boolean | null;
  exit: string | null;
  direct: boolean;
  ready: boolean;
}

export interface IdentitiesView {
  separateIdentities: SeparateIdentities;
  /** The console reaches the host's identity files. */
  channel: boolean;
  /** The host reported within two minutes. */
  reported: boolean;
  exits: { on: boolean; up: number; free: number } | null;
  problem: string | null;
}

export interface AccountPlacement {
  app?: PrimaryDeviceApp | undefined;
  otherApp?: boolean | undefined;
  appSharing?: AppSharing | undefined;
}

export interface CapacityUserView {
  id: number;
  label: string;
  kind: AndroidUserKind;
  running: boolean;
  startsWithAndroid: boolean | null;
  apps: Array<{
    app: PrimaryDeviceApp; name: string; installed: boolean | null; used: number;
    /** The accounts it holds, by name; absent from consoles before app sharing. */
    accounts?: string[] | undefined;
    free: number; limit: number; refusal?: string | undefined;
    identity?: AppIdentityView | undefined;
  }>;
}

export type NextPlacement = { slot: string; app: PrimaryDeviceApp; androidUser: number; label: string } | { slot: null; reason: string };

export interface PlacementView {
  /** The share of the device's accounts in WhatsApp Business, 0 to 100; the rest in WhatsApp. */
  businessShare: number;
  appSharing: AppSharing;
  identities: IdentitiesView;
  /** The exits identities of their own leave through (primaryDeviceExits.ts); null without the host's folder. */
  exits?: ExitsView | null | undefined;
  /** The accounts the device holds now, per app. */
  mix: Record<PrimaryDeviceApp, number>;
  revision: number;
  updatedAt: string | null;
  accounts: Array<AccountPlacement & { whatsAppAccountId: string; displayName: string }>;
  users: CapacityUserView[];
  next: NextPlacement;
}

export interface AccountPlacementView extends AccountPlacement {
  /** Its own app; null: the policy's share picks one. */
  effectiveApp: PrimaryDeviceApp | null;
  effectiveSharing: AppSharing;
  businessShare: number;
  policySharing: AppSharing;
  separateIdentities: SeparateIdentities;
  revision: number;
}

export const APP_SHARING_NAMES: Record<AppSharing, string> = {
  never: 'Never share apps',
  'when-full': 'Share when out of room',
  always: 'Share apps'
};

/** Client copies of primaryDeviceExits.ts's views. */
export interface ExitView {
  name: string;
  up: boolean;
  handshakeAt: string | null;
  identities: string[];
  assigned: string[];
  system: boolean;
  problem: string | null;
}

export interface ExitsView {
  reported: boolean;
  canSeal: boolean;
  whenFull: 'refuse' | 'share' | null;
  system: string | null;
  direct: string[];
  assign: Record<string, string>;
  exits: ExitView[];
  keys: Array<{ name: string; publicKey: string }>;
  apps: string[];
  recent: Array<{ id: string; ok: boolean; message: string; at: string }>;
}

export interface ExitResult {
  ok: boolean;
  message: string | null;
  exits: ExitsView;
}

/** "WhatsApp Business on Android user 10", from Silver Rabbit's "com.whatsapp.w4b@10". */
export function identityKeyText(key: string): string {
  const [pkg, user] = [key.slice(0, key.lastIndexOf('@')), key.slice(key.lastIndexOf('@') + 1)];
  const app = pkg === 'com.whatsapp.w4b' ? 'WhatsApp Business' : pkg === 'com.whatsapp' ? 'WhatsApp' : pkg;
  return `${app} on Android user ${user}`;
}

/** What the host reports of separate identities, in a line. */
export function identitiesText(identities: IdentitiesView): string {
  const choice = SEPARATE_IDENTITIES_NAMES[identities.separateIdentities];
  if (!identities.channel) return `${choice} · the console cannot reach the host's identity service`;
  if (!identities.reported) return `${choice} · the host has not reported identities in the last two minutes`;
  const exits = identities.exits;
  const pools = exits ? exits.on ? `${exits.free} of ${exits.up} exits free` : 'exits are off: identities share the host\'s address' : null;
  return [choice, pools, identities.problem].filter(Boolean).join(' · ');
}

/** An app's identity, in words: "own identity (exit pt-lis-wg-201)". */
export function appIdentityText(identity: AppIdentityView): string {
  if (identity.choice === 'none') return 'the device\'s own identity';
  const own = identity.direct ? 'own device, host\'s address' : identity.exit ? `own identity (exit ${identity.exit})` : identity.device ? 'own device, no exit yet' : 'own identity at its next start';
  if (identity.choice === 'keeps') {
    if (identity.device === null) return 'keeps its identity';
    return identity.device || identity.exit ? own : 'the device\'s own identity';
  }
  return identity.ready ? own : 'own identity, but no exit is free';
}

/** "30 % WhatsApp · 70 % WhatsApp Business". */
export function businessShareText(businessShare: number): string {
  if (businessShare >= 100) return 'All in WhatsApp Business';
  if (businessShare <= 0) return 'All in WhatsApp';
  return `${100 - businessShare} % WhatsApp · ${businessShare} % WhatsApp Business`;
}

export interface DeviceCheckView {
  state: 'checking' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string | undefined;
  error?: string | undefined;
}

export interface DeviceStatusView {
  available: boolean;
  problem?: string | undefined;
  revision?: string | null | undefined;
  device?: {
    reachable: boolean;
    booted: boolean;
    androidUsers: Array<{ id: number; running: boolean; label?: string | undefined }>;
    apps: Array<{ app: PrimaryDeviceApp; name: string; version: string | null }>;
  } | null | undefined;
  activity?: { kind: ActivityKind; text: string; account?: SlotAccount | undefined } | undefined;
  viewport?: { available: boolean; input: boolean; resizable: boolean; width: number; height: number } | null | undefined;
  slots?: SlotView[] | undefined;
  capacity?: Array<{ app: PrimaryDeviceApp; name: string; free: number; used: number; total: number }> | undefined;
  /** Absent from consoles before the placement policy (12-07). */
  placement?: PlacementView | null | undefined;
  job?: OnboardingView | null | undefined;
  workspaceLink?: { whatsAppSessionId: string; state: string } | null | undefined;
  recent?: OnboardingView[] | undefined;
  check?: DeviceCheckView | null | undefined;
}

export interface LinkedDevicesView {
  state: 'checking' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string | undefined;
  devices: Array<{ name: string; status: string }>;
  error?: string | undefined;
}

export interface ProviderRelinkView {
  providerId: string;
  attempts: number;
  limit: number;
  streak: number;
  lastResult?: string | undefined;
  lastAttemptAt?: string | undefined;
  nextAt?: string | undefined;
  waiting?: 'backoff' | 'daily-limit' | undefined;
}

export interface DeviceAccountView {
  companion?: { slot: number; enforced: boolean; model: string; os: string; pairingLabel: string; applied: boolean; route: string | null;
    state: 'ready' | 'reported' | 'blocked' | 'unknown'; detail: string; manualExit: string | null; exits: string[] } | null;
  available: boolean;
  problem?: string | undefined;
  slot: SlotView | null;
  app: PrimaryDeviceApp | null;
  moveTo: PrimaryDeviceApp[];
  moveDestination?: string;
  /** Absent from consoles before the placement policy (12-07). */
  placement?: AccountPlacementView | null | undefined;
  /** The Android user that holds the account, with its kind. */
  androidUserLabel?: string | undefined;
  job: OnboardingView | null;
  busyWith?: string | undefined;
  relinks: ProviderRelinkView[];
  linkedDevices: LinkedDevicesView | null;
}

/** A device answer that came from this console; a fixture or an older console answers something else. */
export function isDeviceAccountView(value: unknown): value is DeviceAccountView {
  return typeof value === 'object' && value !== null && (value as { available?: unknown }).available === true
    && Array.isArray((value as { relinks?: unknown }).relinks) && Array.isArray((value as { moveTo?: unknown }).moveTo);
}

export function isDeviceStatusView(value: unknown): value is DeviceStatusView {
  return typeof value === 'object' && value !== null && typeof (value as { available?: unknown }).available === 'boolean';
}

export function appName(app: PrimaryDeviceApp): string {
  return APP_NAMES[app] ?? app;
}

/** The service's label for the user (with its kind) when it sent one. */
export function androidUserLabel(id: number, label?: string | undefined): string {
  return label ?? (id === 0 ? 'Android user 0 (owner)' : `Android user ${id}`);
}

/** Where a placement goes, or why it cannot, in a sentence. */
export function nextPlacementText(next: NextPlacement): string {
  return next.slot === null ? next.reason : next.label;
}

const SLOT_STATE: Record<SlotState, { text: string; tone: Tone }> = {
  free: { text: 'Free', tone: 'neutral' },
  registering: { text: 'Registering', tone: 'info' },
  registered: { text: 'Holds the account', tone: 'ok' },
  'logged-out': { text: 'Logged out', tone: 'warning' },
  banned: { text: 'Banned by WhatsApp', tone: 'critical' },
  unknown: { text: 'Not checked yet', tone: 'neutral' }
};

export function slotState(state: SlotState): { text: string; tone: Tone } {
  return SLOT_STATE[state] ?? { text: state, tone: 'neutral' };
}

export function activityTone(kind: ActivityKind | undefined): Tone {
  if (kind === 'idle') return 'ok';
  if (kind === 'offline') return 'critical';
  if (kind === 'unknown' || !kind) return 'neutral';
  return 'info';
}

const PROVIDER_NAMES: Record<string, string> = {
  whatsmeow: 'WhatsApp connection',
  web: 'WhatsApp Web',
  'console-workspace': 'WhatsApp Web in the console'
};

export function providerName(providerId: string): string {
  return PROVIDER_NAMES[providerId] ?? providerId;
}

/** The relink supervisor's record of one provider, in a sentence. */
export function relinkText(relink: ProviderRelinkView): string {
  const tries = `${relink.attempts} of ${relink.limit} automatic relink${relink.limit === 1 ? '' : 's'} in the last 24 hours`;
  const last = relink.lastAttemptAt ? `; the last ${formatWhen(relink.lastAttemptAt)}${relink.lastResult ? ` (${relink.lastResult})` : ''}` : '';
  const next = relink.waiting === 'daily-limit' && relink.nextAt
    ? `. The daily limit is reached: the next try is ${formatWhen(relink.nextAt)}.`
    : relink.waiting === 'backoff' && relink.nextAt ? `. It waits after failures: the next try is ${formatWhen(relink.nextAt)}.` : '.';
  return `${tries}${last}${next}`;
}

/** The newest version of each device app, for a details list. */
export function appVersions(status: DeviceStatusView): Array<{ label: string; value: string }> {
  return (status.device?.apps ?? []).map((app) => ({ label: `${app.name} version`, value: app.version ?? 'Not installed' }));
}
