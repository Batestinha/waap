/**
 * Where an operator can open an account's WhatsApp Remote, and which place the console recommends.
 *
 * - **Primary** is the primary device's own screen. It is cheap, but one device shows one account
 *   at a time.
 * - **Linked device** is the account's WhatsApp Web workspace, a linked device. It costs a Chromium
 *   per window, but every account has its own.
 *
 * One account can be open in both at once: one operator acts on Primary while another acts on
 * Linked device. Primary is recommended whenever it is free.
 *
 * Primary is locked for interacting while another operator acts on it; watching it stays
 * allowed. Showing another account there is locked while another operator looks at it, because
 * switching accounts would take the screen from them.
 *
 * Windows give way in this order:
 * - A window nobody has open gives way at once.
 * - A window that only the asking operator has in front of them, or that is open only in hidden
 *   tabs, gives way only when nothing else is free.
 * - A window another operator is looking at never gives way.
 *
 * A window never moves while it is open.
 */

export type LaneDisplay = 'primary-device' | 'web';

/** What an operator asked for: `auto` takes the recommended place. */
export type DisplayPreference = 'auto' | LaneDisplay;

/** A window open on the device's screen or in WhatsApp Web, as the asking operator sees it. */
export interface OpenWindow {
  whatsAppSessionId: string;
  /** Every viewer connected to it, hidden tabs included. */
  viewers: number;
  /** Another operator's login has it in front of them (a visible viewer). */
  othersWatching: boolean;
  /** Another operator acts on it: holds control and used it lately. */
  othersInteracting: boolean;
}

export interface ChoiceInput {
  whatsAppSessionId: string;
  /** The device holds this account (a registered slot) and offers its screen with input. */
  deviceOffersAccount: boolean;
  /**
   * A device step (linking, a check) holds the device: nobody watches or acts on Primary until it ends, and its
   * viewers move to Linked device (user 12-06).
   */
  deviceBusy: boolean;
  /** The window on the device's screen, of any account. */
  deviceWindow: OpenWindow | null;
  /** WhatsApp Web can show this account. For an account the device holds: its workspace is linked. */
  webUsable: boolean;
  /** The open WhatsApp Web windows of every account, this one's included. */
  webWindows: OpenWindow[];
  /** How many WhatsApp Web windows the viewer service may run at once. */
  webWindowCap: number;
}

export type ChoiceRefusal = 'device-unavailable' | 'device-busy' | 'display-in-use' | 'display-controlled' | 'web-unavailable' | 'web-full';

export interface DisplayChoice {
  display: LaneDisplay;
  /** A window of this account is open there. */
  open: boolean;
  /** The operator may watch the account there now, by joining or opening a window. */
  view: boolean;
  /** The operator may act on the account there now. */
  interact: boolean;
  /** Opening there closes this account's window first. */
  reclaim: string | null;
  /** The window that closes still has viewers, who wait until a window is free. */
  displaces: boolean;
  /** Why the operator may not watch or act there. */
  reason: ChoiceRefusal | null;
}

export interface Choices {
  primary: DisplayChoice;
  linkedDevice: DisplayChoice;
  /** Where the account opens on `auto`; null when it must wait. */
  recommended: LaneDisplay | null;
}

export function displayChoices(input: ChoiceInput): Choices {
  const primary = primaryChoice(input);
  const linkedDevice = linkedDeviceChoice(input);
  // A busy device shows nothing until its step ends, so WhatsApp Web, when free, shows the account now.
  const order = input.deviceBusy ? [linkedDevice, primary] : [primary, linkedDevice];
  const recommended = order.find(choice => choice.interact && !choice.displaces)
    ?? order.find(choice => choice.interact)
    // Nowhere to act: watch Primary when it already shows this account.
    ?? (primary.open && primary.view ? primary : undefined);
  return { primary, linkedDevice, recommended: recommended?.display ?? null };
}

/** The place `preference` opens: null when the operator may not watch there now. Automatic retries never displace anyone. */
export function chosenDisplay(choices: Choices, preference: DisplayPreference, displace = true): LaneDisplay | null {
  const allowed = (choice: DisplayChoice) => choice.view && (displace || !choice.displaces);
  if (preference === 'primary-device') return allowed(choices.primary) ? 'primary-device' : null;
  if (preference === 'web') return allowed(choices.linkedDevice) ? 'web' : null;
  if (!choices.recommended) return null;
  // The recommendation displaces someone only when no place is free.
  return allowed(choices.recommended === 'primary-device' ? choices.primary : choices.linkedDevice) ? choices.recommended : null;
}

function primaryChoice(input: ChoiceInput): DisplayChoice {
  const choice: DisplayChoice = { display: 'primary-device', open: false, view: false, interact: false, reclaim: null, displaces: false, reason: null };
  if (!input.deviceOffersAccount) return { ...choice, reason: 'device-unavailable' };
  // User 12-06: "the ui should remain unavailable for remoting while these [background jobs] run".
  if (input.deviceBusy) return { ...choice, open: input.deviceWindow?.whatsAppSessionId === input.whatsAppSessionId, reason: 'device-busy' };
  const holder = input.deviceWindow;
  if (!holder) return { ...choice, view: true, interact: true };
  if (holder.whatsAppSessionId === input.whatsAppSessionId) {
    // Watching is always allowed; acting waits while another operator acts.
    return holder.othersInteracting
      ? { ...choice, open: true, view: true, reason: 'display-controlled' }
      : { ...choice, open: true, view: true, interact: true };
  }
  if (holder.othersWatching || holder.othersInteracting) return { ...choice, reason: 'display-in-use' };
  return { ...choice, view: true, interact: true, reclaim: holder.whatsAppSessionId, displaces: holder.viewers > 0 };
}

function linkedDeviceChoice(input: ChoiceInput): DisplayChoice {
  const choice: DisplayChoice = { display: 'web', open: false, view: false, interact: false, reclaim: null, displaces: false, reason: null };
  // An open window of this account is joined; control passes between its viewers as before.
  if (input.webWindows.some(window => window.whatsAppSessionId === input.whatsAppSessionId)) {
    return { ...choice, open: true, view: true, interact: true };
  }
  if (!input.webUsable) return { ...choice, reason: 'web-unavailable' };
  if (input.webWindows.length < input.webWindowCap) return { ...choice, view: true, interact: true };
  const giving = input.webWindows.find(window => window.viewers === 0)
    ?? input.webWindows.find(window => !window.othersWatching && !window.othersInteracting);
  return giving
    ? { ...choice, view: true, interact: true, reclaim: giving.whatsAppSessionId, displaces: giving.viewers > 0 }
    : { ...choice, reason: 'web-full' };
}

/** The operator's words for a refusal; `holder` names the account Primary shows. */
export function choiceRefusal(reason: ChoiceRefusal, holder: string | null): string {
  switch (reason) {
    case 'device-unavailable':
      return 'Primary is unavailable: the primary device does not hold this account or cannot show its screen.';
    case 'device-busy':
      return 'Primary is unavailable while the primary device runs a background step (linking, a check, a backup). Use Linked device until it ends.';
    case 'display-in-use':
      return `Primary shows ${holder ?? 'another account'} for another operator.`;
    case 'display-controlled':
      return 'Another operator is acting on Primary. You can watch, or open Linked device to act.';
    case 'web-unavailable':
      return 'Linked device is unavailable: this account\'s WhatsApp Web workspace is not linked.';
    case 'web-full':
      return 'Every Linked device window is in use by other operators.';
  }
}

/** Why an account cannot open anywhere now: both refusals. */
export function waitingNotice(choices: Choices, holder: string | null): string {
  const reasons = [choices.primary.reason, choices.linkedDevice.reason]
    .filter((reason): reason is ChoiceRefusal => reason !== null)
    .map(reason => choiceRefusal(reason, holder));
  return [...reasons, 'WhatsApp Remote opens when a window is free.'].join(' ');
}
