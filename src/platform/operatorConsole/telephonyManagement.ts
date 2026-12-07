import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { AuditLogger } from '../audit/auditLog';
import { primaryDeviceNumber } from '../primaryDevice/client';
import { formattedPhoneNumber, normalizePhoneNumber } from '../whatsapp/accountService';
import {
  carrierIdSchema,
  carrierRuleBodySchema,
  maskNumber,
  profileIdSchema,
  ruleOverridesSchema,
  type Call,
  type CarrierRule,
  type Download,
  type Hello,
  type Message,
  type Profile,
  type TelephonyEvent
} from '../../../packages/telephony-protocol/src';
import { TelephonyRequestError, TelephonyUnavailableError, type TelephonyClient } from '../telephony/client';

/** What the sidecar is told made a change: console actions are audited here, without an operator identity. */
const UPDATED_BY = 'operator console';
const EVENT_CURSOR_KEY = 'operatorConsole.telephony.eventCursor';
const EVENT_POLL_MS = 60_000;
const RECENT = 30;

/** A profile on the card, with the console's account for its number. */
export interface TelephonyProfileView extends Profile {
  /** The number as the console shows numbers (+351…). */
  phoneNumber: string | null;
  account: { whatsAppAccountId: string; displayName: string | null } | null;
}

export interface TelephonyStatusView {
  /** This install has a telephony sidecar. */
  available: boolean;
  /** The sidecar answered. */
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

const numberInput = z.string().trim().max(32).transform((value, ctx) => {
  const number = primaryDeviceNumber(normalizePhoneNumber(value));
  if (!number) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter the number with its country code, e.g. +351 912 345 678.' });
  return number ?? '';
});
const profilePatchInput = z.object({
  phoneNumber: numberInput.nullable().optional(),
  carrier: carrierIdSchema.nullable().optional(),
  nickname: z.string().trim().min(1).max(64).nullable().optional(),
  overrides: ruleOverridesSchema.optional(),
  home: z.literal(true).optional()
}).strict();
const deleteInput = z.object({ iccidTail: z.string().regex(/^\d{4}$/, 'Type the last 4 digits of the profile\'s ICCID.') }).strict();
const downloadInput = z.object({
  activationCode: z.string().trim().regex(/^LPA:1\$[^$\s]{3,255}\$[^$\s]{0,255}(\$[^$\s]{0,255})?$/i, 'Paste the carrier\'s activation code, LPA:1$…'),
  confirmationCode: z.string().trim().min(1).max(32).optional(),
  phoneNumber: numberInput.optional(),
  carrier: carrierIdSchema.optional(),
  nickname: z.string().trim().min(1).max(64).optional()
}).strict();
const ussdInput = z.object({ code: z.string().trim().regex(/^[*#0-9]{2,30}$/, 'A USSD code is made of *, # and digits, e.g. *#100#.') }).strict();
const carrierInput = z.object({ rule: carrierRuleBodySchema }).strict();
const retentionInput = z.object({ force: z.boolean().default(false) }).strict();

export interface TelephonyManagementDeps {
  telephony: Pick<TelephonyClient, 'hello' | 'profiles' | 'patchProfile' | 'deleteProfile' | 'ussd' | 'download' | 'downloadState' | 'carriers'
    | 'putCarrier' | 'deleteCarrier' | 'messages' | 'calls' | 'events' | 'runRetention'>;
  db: Pick<PrismaClient, 'whatsAppAccount' | 'botSetting'>;
  audit: AuditLogger;
  log: (line: string) => void;
}

/**
 * The console's view of the telephony sidecar (ops/telephony): the modem, the eSIM profiles on its card with the
 * console's account for each number, carrier rules, recent SMS (codes masked), calls and events. Every change is
 * audited. The sidecar's warnings reach the notification center as audit rows (`telephony.event.<kind>`).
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
    const profileId = parse(profileIdSchema, id, 'Unknown profile.');
    const input = parse(profilePatchInput, raw ?? {});
    const { phoneNumber, ...rest } = input;
    const profile = await this.call(() => this.deps.telephony.patchProfile(profileId, {
      ...rest,
      ...(phoneNumber !== undefined ? { number: phoneNumber } : {}),
      updatedBy: UPDATED_BY
    }));
    await this.record('operator_console.telephony.profile_updated', { profileId }, { fields: Object.keys(input) });
    return (await this.withAccounts([profile]))[0]!;
  }

  async deleteProfile(id: string, raw: unknown): Promise<{ deleted: true }> {
    const profileId = parse(profileIdSchema, id, 'Unknown profile.');
    const { iccidTail } = parse(deleteInput, raw ?? {});
    await this.call(() => this.deps.telephony.deleteProfile(profileId, iccidTail, UPDATED_BY));
    await this.record('operator_console.telephony.profile_deleted', { profileId }, { iccidTail });
    return { deleted: true };
  }

  /** Downloads a profile onto the card. The activation code is single-use: never audited, logged or returned. */
  async download(raw: unknown): Promise<Download> {
    const { phoneNumber, ...input } = parse(downloadInput, raw ?? {});
    const download = await this.call(() => this.deps.telephony.download({ ...input, ...(phoneNumber ? { number: phoneNumber } : {}), updatedBy: UPDATED_BY }));
    await this.record('operator_console.telephony.profile_download_started', { downloadId: download.id },
      { carrier: input.carrier ?? null, withNumber: Boolean(phoneNumber) });
    return download;
  }

  downloadState(id: string): Promise<Download> {
    return this.call(() => this.deps.telephony.downloadState(parse(z.string().uuid(), id, 'Unknown download.')));
  }

  async ussd(id: string, raw: unknown): Promise<{ reply: string | null; balance: number | null; validUntil: string | null }> {
    const profileId = parse(profileIdSchema, id, 'Unknown profile.');
    const { code } = parse(ussdInput, raw ?? {});
    const result = await this.call(() => this.deps.telephony.ussd(profileId, code));
    await this.record('operator_console.telephony.ussd_sent', { profileId }, { code, answered: result.reply !== null });
    return result;
  }

  async putCarrier(id: string, raw: unknown): Promise<CarrierRule> {
    const carrierId = parse(carrierIdSchema, id, 'A carrier id is 2–32 lowercase letters, digits or dashes.');
    const { rule } = parse(carrierInput, raw ?? {});
    const before = (await this.call(() => this.deps.telephony.carriers())).find((carrier) => carrier.id === carrierId);
    const saved = await this.call(() => this.deps.telephony.putCarrier(carrierId, rule, UPDATED_BY));
    await this.record('operator_console.telephony.carrier_rule_saved', { carrierId, name: rule.name },
      { version: saved.version, before: before?.rule ?? null, after: saved.rule });
    return saved;
  }

  async deleteCarrier(id: string): Promise<{ deleted: true }> {
    const carrierId = parse(carrierIdSchema, id, 'Unknown carrier rule.');
    const before = (await this.call(() => this.deps.telephony.carriers())).find((carrier) => carrier.id === carrierId);
    await this.call(() => this.deps.telephony.deleteCarrier(carrierId));
    await this.record('operator_console.telephony.carrier_rule_deleted', { carrierId, name: before?.rule.name ?? carrierId }, { before: before?.rule ?? null });
    return { deleted: true };
  }

  async runRetention(id: string, raw: unknown): Promise<TelephonyProfileView> {
    const profileId = parse(profileIdSchema, id, 'Unknown profile.');
    const { force } = parse(retentionInput, raw ?? {});
    const profile = await this.call(() => this.deps.telephony.runRetention(profileId, force));
    await this.record('operator_console.telephony.retention_run', { profileId }, { force });
    return (await this.withAccounts([profile]))[0]!;
  }

  /** Turns the sidecar's warnings into audit rows for the notification center, once a minute. */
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
   * Audits every warning or critical event after the stored cursor. A sidecar whose state was replaced counts from 0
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
      const profiles = new Map((await this.deps.telephony.profiles()).map((profile) => [profile.id, profile]));
      for (const event of events) {
        if ((auditedUntil === null || event.at > auditedUntil) && event.severity !== 'info') {
          const profile = event.profileId ? profiles.get(event.profileId) : undefined;
          await this.record(`telephony.event.${event.kind}`,
            { profileId: event.profileId, label: profile ? profileLabel(profile) : 'Telephony' },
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

/** A profile as notifications name it: its nickname, else its number's last digits. */
export function profileLabel(profile: Pick<Profile, 'nickname' | 'number' | 'iccidTail'>): string {
  return profile.nickname ?? (profile.number ? maskNumber(profile.number) : `Profile …${profile.iccidTail}`);
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown, message?: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new TelephonyConsoleError(400, message ?? result.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; '));
}

function problemText(error: unknown): string {
  if (error instanceof TelephonyUnavailableError) return `The telephony service does not answer (${error.message.replace(/^The telephony sidecar /, '')})`;
  return error instanceof Error ? error.message : String(error);
}
