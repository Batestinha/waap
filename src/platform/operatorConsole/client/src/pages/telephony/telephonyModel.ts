import type { Tone } from '../../components/modern';
import type {
  Call, CarrierRule, CarrierRuleBody, Hello, Message, Profile, QualifyingEvent, RetentionTarget, TelephonyEvent
} from '../../../../../../../packages/telephony-protocol/src';

export type { Call, CarrierRule, CarrierRuleBody, Hello, Message, Profile, QualifyingEvent, RetentionTarget, TelephonyEvent };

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

export const EVENT_NAMES: Record<QualifyingEvent, string> = {
  call: 'A call', sms: 'An SMS', ussd: 'A USSD request', data: 'Mobile data', topup: 'A top-up'
};

export const PROOF_NAMES: Record<CarrierRuleBody['proof'], string> = {
  'balance-drop': 'The balance went down',
  'charge-sms': 'The carrier sent a charge SMS',
  'event-completed': 'The event completed',
  none: 'Nothing (warn that it is unproven)'
};

export const HOLDER_NAMES: Record<NonNullable<Hello['holder']>, string> = {
  registration: 'Receiving a WhatsApp code',
  check: 'Checking a number',
  retention: 'Keeping a number alive',
  download: 'Changing the card',
  home: 'Returning to the home number'
};

/** The profile as rows and notifications name it. */
export function profileTitle(profile: TelephonyProfileView): string {
  return profile.account?.displayName ?? profile.nickname ?? profile.phoneNumber ?? `Profile …${profile.iccidTail}`;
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

/** A new carrier rule: every value is the operator's to set; nothing here is a carrier's term. */
export function blankRule(): CarrierRuleBody {
  return {
    name: '',
    status: 'unconfirmed',
    source: '',
    inactivityDays: 60,
    marginDays: 15,
    visitEveryDays: 7,
    qualifyingEvents: ['call'],
    call: { minConnectedSeconds: 30, answerTimeoutSeconds: 45, target: { kind: 'configured-default' } },
    sms: null,
    ussd: { balanceCode: null, balanceRegex: null, validityRegex: null, ownNumberCode: null },
    data: null,
    chargeSms: { senders: [], regex: null },
    proof: 'event-completed',
    lowBalance: null,
    topUp: null
  };
}
