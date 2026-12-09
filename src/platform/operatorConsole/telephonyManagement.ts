import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../audit/auditLog';
import { primaryDeviceNumber } from '../primaryDevice/client';
import { formattedPhoneNumber, normalizePhoneNumber } from '../whatsapp/accountService';
import {
  labelSchema,
  maskNumber,
  noteSchema,
  profileIdSchema,
  type Call,
  type CarrierRule,
  type Hello,
  type Message,
  type Profile,
  type TelephonyEvent
} from '../../../packages/telephony-protocol/src';
import { TelephonyRequestError, TelephonyUnavailableError, type TelephonyClient } from '../telephony/client';

/** What Columbarium is told made a change: console actions are audited here, without an operator identity. */
const UPDATED_BY = 'operator console';
const EVENT_CURSOR_KEY = 'operatorConsole.telephony.eventCursor';
const EVENT_POLL_MS = 60_000;
const RECENT = 30;

/** One of the console's numbers, with the console's account for it. */
export interface TelephonyProfileView extends Profile {
  /** The number as the console shows numbers (+351…). */
  phoneNumber: string | null;
  account: { whatsAppAccountId: string; displayName: string | null } | null;
}

export interface TelephonyStatusView {
  /** This install has Columbarium. */
  available: boolean;
  /** Columbarium answered. */
  reachable?: boolean | undefined;
  problem?: string | undefined;
  hello?: Hello | undefined;
  profiles?: TelephonyProfileView[] | undefined;
  carriers?: CarrierRule[] | undefined;
  /** Newest first. */
  messages?: Message[] | undefined;
  calls?: Call[] | undefined;
  events?: TelephonyEvent[] | undefined;
}

export class TelephonyConsoleError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

/** What an owner may change: what the number is for, and how often Columbarium collects its SMS. */
const profilePatchInput = z.object({
  label: labelSchema.nullable().optional(),
  note: noteSchema.nullable().optional(),
  collectEveryHours: z.number().int().min(1).max(168).nullable().optional()
}).strict();

export interface TelephonyManagementDeps {
  telephony: Pick<TelephonyClient, 'hello' | 'profiles' | 'patchProfile' | 'reportActivity' | 'carriers' | 'messages' | 'calls' | 'events'>;
  db: Pick<PrismaClient, 'whatsAppAccount' | 'botSetting'>;
  audit: AuditLogger;
  log: (line: string) => void;
}

/**
 * The console's view of its numbers in Columbarium, the telephony platform (Batestinha/columbarium), where the console
 * is an ordinary consumer: the modem, the numbers Columbarium's admin gave it with the console's account for each,
 * recent SMS (codes masked), calls and events. It changes only what an owner may: a number's label, note and
 * collection, and reports a number in a phone as used. Adding numbers, carrier rules, USSD, deletes and moving numbers
 * to and from phones are Columbarium's admin's (`columbarium` on the host).
 * Every change is audited. Columbarium's warnings reach the notification center as audit rows
 * (`telephony.event.<kind>`).
 */
export class TelephonyManagementService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly deps: TelephonyManagementDeps) {}

  async status(): Promise<TelephonyStatusView> {
    let hello: Hello;
    try {
      hello = await this.deps.telephony.hello();
    } catch (error) {
      return { available: true, reachable: false, problem: problemText(error) };
    }
    try {
      const [profiles, carriers, messages, calls, events] = await Promise.all([
        this.deps.telephony.profiles(),
        this.deps.telephony.carriers(),
        this.deps.telephony.messages(undefined, RECENT),
        this.deps.telephony.calls(undefined, RECENT),
        this.deps.telephony.events(Math.max(0, (hello.lastEventSeq ?? 0) - RECENT), RECENT)
      ]);
      return {
        available: true,
        reachable: true,
        hello,
        profiles: await this.withAccounts(profiles),
        carriers,
        messages,
        calls,
        events: [...events].reverse()
      };
    } catch (error) {
      return { available: true, reachable: true, hello, problem: problemText(error) };
    }
  }

  async patchProfile(id: string, raw: unknown): Promise<TelephonyProfileView> {
    const profileId = parse(profileIdSchema, id, 'Unknown number.');
    const input = parse(profilePatchInput, raw ?? {});
    const profile = await this.call(() => this.deps.telephony.patchProfile(profileId, { ...input, updatedBy: UPDATED_BY }));
    await this.record('operator_console.telephony.profile_updated', { profileId }, { fields: Object.keys(input) });
    return (await this.withAccounts([profile]))[0]!;
  }

  /** The number is in a phone and was used there, which counts as its carrier activity (Columbarium's reminder asks for it). */
  async reportActivity(id: string): Promise<TelephonyProfileView> {
    const profileId = parse(profileIdSchema, id, 'Unknown number.');
    const profile = await this.call(() => this.deps.telephony.reportActivity(profileId, UPDATED_BY));
    await this.record('operator_console.telephony.activity_reported', { profileId }, {});
    return (await this.withAccounts([profile]))[0]!;
  }

  /** Turns Columbarium's warnings into audit rows for the notification center, once a minute. */
  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      await this.collectEvents().catch(() => undefined);
      if (this.running) {
        this.timer = setTimeout(() => void tick(), EVENT_POLL_MS);
        this.timer.unref();
      }
    };
    this.timer = setTimeout(() => void tick(), 5_000);
    this.timer.unref();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * Audits every warning or critical event after the stored cursor. A Columbarium whose state was replaced counts from 0
   * again: its events are read from the start, skipping any not newer than the last one audited.
   */
  async collectEvents(): Promise<number> {
    const hello = await this.deps.telephony.hello();
    const stored = cursorSchema.safeParse((await this.deps.db.botSetting.findUnique({ where: { key: EVENT_CURSOR_KEY } }))?.valueJson);
    const stateId = hello.stateId ?? null;
    let cursor: EventCursor = stored.success ? stored.data : { stateId, seq: 0, at: null };
    const replaced = (cursor.stateId !== null && stateId !== null && cursor.stateId !== stateId) || (hello.lastEventSeq ?? 0) < cursor.seq;
    // Replaced: events up to the last one audited (by time) were audited already.
    const auditedUntil = replaced ? cursor.at : null;
    if (replaced) cursor = { stateId, seq: 0, at: cursor.at };
    let audited = 0;
    for (;;) {
      const events = await this.deps.telephony.events(cursor.seq, 200);
      if (!events.length) break;
      const profiles = new Map((await this.withAccounts(await this.deps.telephony.profiles())).map((profile) => [profile.id, profile]));
      for (const event of events) {
        if ((auditedUntil === null || event.at > auditedUntil) && event.severity !== 'info') {
          const profile = event.profileId ? profiles.get(event.profileId) : undefined;
          await this.record(`telephony.event.${event.kind}`,
            { profileId: event.profileId, label: profile ? profile.account?.displayName ?? profileLabel(profile) : 'Telephony' },
            { severity: event.severity, message: event.message, seq: event.seq });
          audited += 1;
        }
        cursor = { stateId, seq: event.seq, at: event.at };
      }
      await this.deps.db.botSetting.upsert({
        where: { key: EVENT_CURSOR_KEY },
        create: { key: EVENT_CURSOR_KEY, valueJson: cursor },
        update: { valueJson: cursor }
      });
      if (events.length < 200) break;
    }
    if (audited) this.deps.log(`[telephony] ${audited} telephony warning${audited === 1 ? '' : 's'} sent to notifications.`);
    return audited;
  }

  private async withAccounts(profiles: Profile[]): Promise<TelephonyProfileView[]> {
    const accounts = await this.deps.db.whatsAppAccount.findMany({
      where: { phoneNumber: { not: null } },
      select: { id: true, phoneNumber: true, displayName: true }
    });
    const byNumber = new Map(accounts.map((account) => [primaryDeviceNumber(normalizePhoneNumber(account.phoneNumber)), account]));
    return profiles.map((profile) => {
      const account = profile.number ? byNumber.get(profile.number) : undefined;
      return {
        ...profile,
        phoneNumber: formattedPhoneNumber(profile.number),
        account: account ? { whatsAppAccountId: account.id, displayName: account.displayName } : null
      };
    });
  }

  private async call<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof TelephonyRequestError) throw new TelephonyConsoleError(error.status >= 500 ? 502 : error.status, error.message);
      if (error instanceof TelephonyUnavailableError) throw new TelephonyConsoleError(503, error.message);
      throw error;
    }
  }

  private async record(action: string, targetJson: Record<string, unknown>, metadataJson: Record<string, unknown>): Promise<void> {
    await this.deps.audit.record({ action, targetJson, metadataJson }).catch((error: unknown) => {
      this.deps.log(`[telephony] Could not audit ${action}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

const cursorSchema = z.object({ stateId: z.string().nullable().default(null), seq: z.number().int().min(0), at: z.string().nullable() });
type EventCursor = z.infer<typeof cursorSchema>;

/** A number as notifications name it when no account of the console uses it: its label, else its nickname, else its last digits. */
export function profileLabel(profile: Pick<Profile, 'label' | 'nickname' | 'number' | 'iccidTail'>): string {
  return profile.label ?? profile.nickname ?? (profile.number ? maskNumber(profile.number) : `Number …${profile.iccidTail}`);
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown, message?: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new TelephonyConsoleError(400, message ?? result.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
}

function problemText(error: unknown): string {
  if (error instanceof TelephonyUnavailableError) return `Columbarium does not answer (${error.message.replace(/^Columbarium /, '')})`;
  return error instanceof Error ? error.message : String(error);
}
