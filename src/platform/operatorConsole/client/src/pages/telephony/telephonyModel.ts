import type { Tone } from '../../components/modern';
import type {
  Call, CarrierRule, Hello, LastActivity, Lifecycle, Message, Profile, TelephonyEvent
} from '../../../../../../../packages/telephony-protocol/src';

export type { Call, CarrierRule, Hello, LastActivity, Lifecycle, Message, Profile, TelephonyEvent };

/** Client copy of the console's telephony view (telephonyManagement.ts). */
export const TELEPHONY_API = '/api/v1/telephony';

export interface TelephonyProfileView extends Profile {
  phoneNumber: string | null;
  account: { whatsAppAccountId: string; displayName: string | null } | null;
}

export interface TelephonyStatusView {
  available: boolean;
  reachable?: boolean;
  problem?: string;
  hello?: Hello;
  profiles?: TelephonyProfileView[];
  carriers?: CarrierRule[];
  messages?: Message[];
  calls?: Call[];
  events?: TelephonyEvent[];
}

export function isTelephonyStatusView(value: unknown): value is TelephonyStatusView {
  return typeof value === 'object' && value !== null && typeof (value as { available?: unknown }).available === 'boolean';
}

export const EVENT_NAMES: Record<LastActivity, string> = {
  call: 'A call',
  sms: 'An SMS',
  ussd: 'A USSD request',
  data: 'Mobile data',
  topup: 'A top-up',
  'incoming-sms': 'An SMS it received',
  reported: 'Use in its phone (reported)'
};

export const HOLDER_NAMES: Record<NonNullable<Hello['holder']>, string> = {
  registration: 'Receiving a code',
  check: 'Checking a number',
  send: 'Sending an SMS',
  retention: 'Keeping a number alive',
  download: 'Changing the card',
  home: 'Returning to the home number'
};

/** Where a number stands in Columbarium; null for an active number on the card, which needs no word. */
export function lifecycleState(profile: Pick<Profile, 'lifecycle' | 'onCard'>): { tone: Tone; text: string } | null {
  switch (profile.lifecycle) {
    case 'leaving': return { tone: 'info', text: 'Moving to a phone' };
    case 'out': return { tone: 'info', text: 'In a phone' };
    case 'discarded': return { tone: 'neutral', text: 'Discarded' };
    default: return profile.onCard ? null : { tone: 'warning', text: 'Not on the card' };
  }
}

/** The number as rows and notifications name it. */
export function profileTitle(profile: TelephonyProfileView): string {
  return profile.account?.displayName ?? profile.label ?? profile.nickname ?? profile.phoneNumber ?? `Number …${profile.iccidTail}`;
}

export function retentionState(profile: TelephonyProfileView): { tone: Tone; text: string } {
  switch (profile.retention.state) {
    case 'ok': return { tone: 'ok', text: 'Kept alive' };
    case 'due': return { tone: 'warning', text: 'Activity due' };
    case 'failed': return { tone: 'critical', text: 'Activity failed' };
    case 'unproven': return { tone: 'warning', text: 'Unproven' };
    default: return { tone: 'neutral', text: 'Not set up' };
  }
}

export function signalText(hello: Hello | undefined): string {
  const network = hello?.modem.network;
  if (!hello?.modem.present) return 'Missing';
  if (!network?.registered) return hello.modem.simReady ? 'Searching' : 'No SIM';
  return [network.operator ?? 'Registered', network.rat?.toUpperCase(), network.roaming ? 'roaming' : null].filter(Boolean).join(' · ');
}

export function modemTone(hello: Hello | undefined): Tone {
  if (!hello?.modem.present) return 'critical';
  if (!hello.modem.network?.registered) return 'warning';
  return 'ok';
}

export function money(amount: number | null | undefined): string | null {
  return amount === null || amount === undefined ? null : amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
