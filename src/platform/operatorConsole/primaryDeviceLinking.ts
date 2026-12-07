import type { PrimaryDeviceClient } from '../primaryDevice/client';
import type { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';

export type PrimaryDeviceLinks = Pick<
  OperatorConsoleWhatsAppLinkService,
  'sessionState' | 'requestPairingCode' | 'unlinkProvider' | 'stopLinkSession' | 'isSessionLinking' | 'primaryDeviceEntry'
>;

export interface PrimaryDeviceLinkTimings {
  /** From the pairing-code request until the provider is linked: the device types the code in about a minute. */
  linkWaitMs: number;
  unlinkWaitMs: number;
  pollMs: number;
}

export const DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS: PrimaryDeviceLinkTimings = { linkWaitMs: 4 * 60_000, unlinkWaitMs: 90_000, pollMs: 3_000 };

export interface PrimaryDeviceClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const systemClock: PrimaryDeviceClock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
};

/**
 * Links one provider of an account by asking it for a pairing code; the link service hands the
 * code to the primary device, which types it in. Resolves `linked`, or why not (never throws for
 * an outcome; a request the link service rejects does throw). Running bots of the session are
 * stopped: the linker owns the credentials until login completes. Starting them again is the
 * caller's job.
 */
export async function linkProviderThroughPrimaryDevice(
  links: PrimaryDeviceLinks,
  input: {
    sessionId: string;
    providerId: string;
    primaryProviderId: string;
    phoneNumber: string;
    whatsAppAccountId: string;
    /** Replace the primary provider's saved credentials (relinking a device WhatsApp removed). */
    freshPrimary: boolean;
    /**
     * Every saved credential belongs to a registration that ended (the number moved to the other
     * WhatsApp app): link anew even where the console still shows the provider linked.
     */
    replace?: boolean | undefined;
  },
  clock: PrimaryDeviceClock = systemClock,
  timings: PrimaryDeviceLinkTimings = DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS
): Promise<string> {
  const primary = input.providerId === input.primaryProviderId;
  if (!primary) {
    const view = providerView(await links.sessionState(input.sessionId), input.providerId);
    if (view?.linked === true && !input.replace) return 'linked';
    if (view?.canUnlink === true) {
      // Saved credentials of a removed device: whatsapp-web.js and Baileys must start clean to pair again.
      await links.unlinkProvider(input.sessionId, {
        providerId: input.providerId,
        primaryProviderId: input.primaryProviderId,
        confirm: true,
        stopRunningRuntime: true
      });
      if (!(await waitUntil(() => !links.isSessionLinking(input.sessionId), timings.unlinkWaitMs, clock, timings.pollMs))) {
        await links.stopLinkSession(input.sessionId).catch(() => undefined);
        return 'unlink timed out';
      }
    }
  }
  const requestedAt = clock.now();
  await links.requestPairingCode(input.sessionId, {
    providerId: input.providerId,
    primaryProviderId: input.primaryProviderId,
    phoneNumber: input.phoneNumber,
    whatsAppAccountId: input.whatsAppAccountId,
    stopRunningRuntime: true,
    waitForResult: true,
    ...(primary && (input.freshPrimary || input.replace) ? { resetAuth: true } : {})
  });
  const deadline = clock.now() + timings.linkWaitMs;
  while (clock.now() < deadline) {
    const entry = links.primaryDeviceEntry(input.sessionId);
    if (entry && entry.at >= requestedAt && (entry.outcome === 'refused' || entry.outcome === 'failed')) {
      await links.stopLinkSession(input.sessionId).catch(() => undefined);
      return `primary device ${entry.outcome}${entry.reason ? ` (${entry.reason})` : ''}`;
    }
    if (!links.isSessionLinking(input.sessionId)) {
      const view = providerView(await links.sessionState(input.sessionId), input.providerId);
      return view?.linked === true ? 'linked' : 'linker ended without a link';
    }
    await clock.sleep(timings.pollMs);
  }
  await links.stopLinkSession(input.sessionId).catch(() => undefined);
  return 'timed out';
}

/**
 * Links the console's WhatsApp Web workspace of an account (role operator-console-browser): the
 * workspace browser asks WhatsApp Web for a link code and `enterCode` has the primary device enter it.
 */
export type WorkspaceLinker = (
  sessionId: string,
  enterCode: (code: string) => Promise<void>,
  signal: AbortSignal,
  /**
   * `closeOpenWorkspace`: an operator asked, so a workspace they have open (showing its QR) is closed for the link.
   * `freshProfile`: the number was registered anew, so the saved profile's login is dead even where its page still
   * shows the account for a moment: clear it and link with a code.
   */
  options?: { closeOpenWorkspace?: boolean; freshProfile?: boolean }
) => Promise<{ status: string; detail: string; reason?: string | undefined }>;

/**
 * The console's WhatsApp Web workspace of an account, the operators' native WhatsApp UI, as a
 * step of onboarding and relinking. Not a bot provider: it links through its own path.
 */
export const CONSOLE_WORKSPACE_STEP = 'console-workspace';

/** A link code entered, the page logging in and the account check, with room to spare. */
export const WORKSPACE_LINK_TIMEOUT_MS = 8 * 60_000;

/**
 * The workspace linker's `reason` while a compatibility check has the account's browser profile. The check lets go
 * by itself within minutes (12-07: the hourly check failed a "Link with the primary device" that ran meanwhile), so a
 * link waits for it, up to `COMPATIBILITY_CHECK_WAIT_MS`, asking again every `COMPATIBILITY_CHECK_POLL_MS`.
 */
export const COMPATIBILITY_CHECK_BUSY = 'compatibility-check';
export const COMPATIBILITY_CHECK_WAIT_MS = 20 * 60_000;
export const COMPATIBILITY_CHECK_POLL_MS = 20_000;
export const WAITING_FOR_COMPATIBILITY_CHECK = 'Waiting for a compatibility check of this account to finish.';

/**
 * Links an account's console WhatsApp Web workspace, the operators' native WhatsApp UI, through
 * the primary device: no person scans a QR. Resolves `linked` (also when it already was), or why
 * not; never throws. Each try has `attemptMs`; `cancel` ends it early. While a compatibility check
 * has the profile it waits for the check (see `COMPATIBILITY_CHECK_BUSY`) and says so by `onWaiting`.
 */
export async function linkWorkspaceThroughPrimaryDevice(
  workspace: WorkspaceLinker,
  device: Pick<PrimaryDeviceClient, 'linkCode'>,
  input: { sessionId: string; number: string; closeOpenWorkspace?: boolean; freshProfile?: boolean },
  options: {
    cancel?: AbortSignal | undefined;
    attemptMs?: number | undefined;
    clock?: PrimaryDeviceClock | undefined;
    compatibilityWaitMs?: number | undefined;
    pollMs?: number | undefined;
    onWaiting?: ((detail: string) => void) | undefined;
  } = {}
): Promise<string> {
  const clock = options.clock ?? systemClock;
  const waitUntil = clock.now() + (options.compatibilityWaitMs ?? COMPATIBILITY_CHECK_WAIT_MS);
  for (;;) {
    const attempt = AbortSignal.timeout(options.attemptMs ?? WORKSPACE_LINK_TIMEOUT_MS);
    const signal = options.cancel ? AbortSignal.any([options.cancel, attempt]) : attempt;
    const result = await workspace(input.sessionId, async (code) => {
      const entered = await device.linkCode(input.number, code);
      if (entered.result !== 'entered') throw new Error(`the primary device did not enter the code (${entered.reason}: ${entered.message})`);
    }, signal, { ...(input.closeOpenWorkspace ? { closeOpenWorkspace: true } : {}), ...(input.freshProfile ? { freshProfile: true } : {}) })
      .catch((error: unknown): { status: string; detail: string; reason?: string | undefined } => ({ status: 'failed', detail: redactedErrorMessage(error) }));
    if (result.status === 'linked' || result.status === 'already-linked') return 'linked';
    if (result.status === 'busy' && result.reason === COMPATIBILITY_CHECK_BUSY && !options.cancel?.aborted && clock.now() < waitUntil) {
      options.onWaiting?.(result.detail);
      await clock.sleep(options.pollMs ?? COMPATIBILITY_CHECK_POLL_MS);
      if (!options.cancel?.aborted) continue;
    }
    return `${result.status}: ${result.detail}`;
  }
}

/** Stops a linker that is still running for the session and waits until it has exited. */
export async function stopLinkerIfRunning(
  links: Pick<PrimaryDeviceLinks, 'isSessionLinking' | 'stopLinkSession'>,
  sessionId: string,
  clock: PrimaryDeviceClock = systemClock,
  timings: PrimaryDeviceLinkTimings = DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS
): Promise<void> {
  if (!links.isSessionLinking(sessionId)) return;
  await links.stopLinkSession(sessionId).catch(() => undefined);
  await waitUntil(() => !links.isSessionLinking(sessionId), timings.unlinkWaitMs, clock, timings.pollMs);
}

export async function waitUntil(condition: () => boolean, timeoutMs: number, clock: PrimaryDeviceClock, pollMs: number): Promise<boolean> {
  const deadline = clock.now() + timeoutMs;
  while (!condition()) {
    if (clock.now() >= deadline) return false;
    await clock.sleep(pollMs);
  }
  return true;
}

export function providerView(state: unknown, providerId: string): { linked?: unknown; canUnlink?: unknown } | undefined {
  if (!isRecord(state) || !isRecord(state.session) || !Array.isArray(state.session.providers)) return undefined;
  const view = state.session.providers.find((p) => isRecord(p) && p.providerId === providerId);
  return isRecord(view) ? view : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An error's message with anything that looks like a phone number replaced. */
export function redactedErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\+?\d[\d ()-]{7,}\d/g, '[number]');
}
