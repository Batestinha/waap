/**
 * Where the console opens an account's native window ("lane").
 *
 * The primary device's display is cheap but shows one account at a time per device. WhatsApp Web
 * costs a Chromium per window, but every account has its own linked workspace. So the device
 * display is the default. WhatsApp Web takes the accounts that cannot have the display right now:
 * it shows another account, or a device step holds the device.
 *
 * A window never moves while it is open; the next open of that account asks again. A window
 * someone else watches is never closed for another. One that nobody watches gives way at once.
 * One that only the asking operator watches gives way last, when nothing is free: that is an
 * operator moving to another account in the same tab.
 */

export type LaneDisplay = 'primary-device' | 'web';

/** What an operator asked for: `auto` lets the console choose. */
export type DisplayPreference = 'auto' | LaneDisplay;

/** An open window, as the asking operator sees it. */
export interface OpenWindow {
  whatsAppSessionId: string;
  viewers: number;
  /** Another operator's login watches or controls it. */
  othersWatching: boolean;
}

export interface PlacementInput {
  /** The device holds this account (a registered slot) and offers its display with input. */
  deviceOffersAccount: boolean;
  /** A device step (linking, a check) holds the device: the display would show it busy. */
  deviceBusy: boolean;
  /** The window on the device display, if one is open. */
  deviceHolder: OpenWindow | null;
  /** WhatsApp Web can show this account. For an account the device holds: its workspace is linked. */
  webUsable: boolean;
  /** The open WhatsApp Web windows, and how many windows the viewer service may run. */
  webWindows: OpenWindow[];
  webWindowCap: number;
  preference: DisplayPreference;
}

export type Placement =
  | { display: LaneDisplay; /** The window that closes first to make room. */ reclaim: string | null }
  | { display: 'none'; reason: PlacementRefusal };

export type PlacementRefusal = 'display-in-use' | 'device-unavailable' | 'web-unavailable' | 'web-full';

export function placeWindow(input: PlacementInput): Placement {
  const holder = input.deviceHolder;
  const vacant = (window: OpenWindow) => window.viewers === 0;
  const yields = (window: OpenWindow) => !window.othersWatching;

  // Without taking anything from anyone.
  const deviceFree = (): Placement | null => {
    if (!input.deviceOffersAccount) return null;
    if (!holder) return { display: 'primary-device', reclaim: null };
    return vacant(holder) ? { display: 'primary-device', reclaim: holder.whatsAppSessionId } : null;
  };
  const webFree = (): Placement | null => {
    if (!input.webUsable) return null;
    if (input.webWindows.length < input.webWindowCap) return { display: 'web', reclaim: null };
    const orphan = input.webWindows.find(vacant);
    return orphan ? { display: 'web', reclaim: orphan.whatsAppSessionId } : null;
  };
  // Last: the asking operator's own window gives way.
  const deviceYielded = (): Placement | null =>
    input.deviceOffersAccount && holder && yields(holder) ? { display: 'primary-device', reclaim: holder.whatsAppSessionId } : null;
  const webYielded = (): Placement | null => {
    if (!input.webUsable) return null;
    const own = input.webWindows.find(yields);
    return own ? { display: 'web', reclaim: own.whatsAppSessionId } : null;
  };
  const refuse = (reason: PlacementRefusal): Placement => ({ display: 'none', reason });
  const webRefusal = (): Placement => refuse(input.webUsable ? 'web-full' : 'web-unavailable');

  if (input.preference === 'web') return webFree() ?? webYielded() ?? webRefusal();
  if (input.preference === 'primary-device') {
    if (!input.deviceOffersAccount) return refuse('device-unavailable');
    return deviceFree() ?? deviceYielded() ?? refuse('display-in-use');
  }
  if (!input.deviceOffersAccount) return webFree() ?? webYielded() ?? webRefusal();
  // A busy device shows nothing until its step ends: WhatsApp Web, when it is free, shows the account now.
  const free = input.deviceBusy ? webFree() ?? deviceFree() : deviceFree() ?? webFree();
  return free ?? deviceYielded() ?? webYielded() ?? refuse(input.webUsable ? 'display-in-use' : 'web-unavailable');
}

/** The operator's words for a refusal; `holder` names the account the device display shows. */
export function placementRefusal(reason: PlacementRefusal, holder: string | null): string {
  switch (reason) {
    case 'display-in-use':
      return holder
        ? `The primary device display shows ${holder} for another operator, and no WhatsApp Web window is free. Join one of the open windows or ask for one to close.`
        : 'The primary device display is in use, and no WhatsApp Web window is free.';
    case 'device-unavailable':
      return 'The primary device cannot show this account.';
    case 'web-unavailable':
      return holder
        ? `The primary device display shows ${holder} for another operator, and this account's WhatsApp Web workspace is not linked.`
        : 'This account\'s WhatsApp Web workspace is not linked.';
    case 'web-full':
      return 'Every WhatsApp Web window is in use by other operators. Try again when one closes.';
  }
}
