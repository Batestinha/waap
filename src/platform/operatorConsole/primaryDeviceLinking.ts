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
  },
  clock: PrimaryDeviceClock = systemClock,
  timings: PrimaryDeviceLinkTimings = DEFAULT_PRIMARY_DEVICE_LINK_TIMINGS
): Promise<string> {
  const primary = input.providerId === input.primaryProviderId;
  if (!primary) {
    const view = providerView(await links.sessionState(input.sessionId), input.providerId);
    if (view?.linked === true) return 'linked';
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
    ...(primary && input.freshPrimary ? { resetAuth: true } : {})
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
