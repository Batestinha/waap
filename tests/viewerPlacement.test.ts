import { describe, expect, it } from 'vitest';
import {
  choiceRefusal, chosenDisplay, displayChoices, waitingNotice, type ChoiceInput, type OpenWindow
} from '../src/platform/operatorConsole/viewerPlacement';

/** A window as operator "me" sees it: how many viewers, whether another operator looks at it or acts on it. */
const window = (whatsAppSessionId: string, viewers: number, othersWatching: boolean, othersInteracting = false): OpenWindow =>
  ({ whatsAppSessionId, viewers, othersWatching, othersInteracting });
const base: ChoiceInput = {
  whatsAppSessionId: 'a', deviceOffersAccount: true, deviceBusy: false, deviceWindow: null,
  webUsable: true, webWindows: [], webWindowCap: 1
};
const choices = (patch: Partial<ChoiceInput>) => displayChoices({ ...base, ...patch });

describe('where an account\'s native UI may open', () => {
  it('recommends a free Primary, and offers Linked device beside it', () => {
    const result = choices({});
    expect(result.recommended).toBe('primary-device');
    expect(result.primary).toMatchObject({ open: false, view: true, interact: true, reclaim: null, reason: null });
    expect(result.linkedDevice).toMatchObject({ open: false, view: true, interact: true, reclaim: null });
  });

  it('takes Primary from a window nobody has open', () => {
    expect(choices({ deviceWindow: window('b', 0, false) }).primary).toMatchObject({ interact: true, reclaim: 'b', displaces: false });
    expect(choices({ deviceWindow: window('b', 0, false) }).recommended).toBe('primary-device');
  });

  it('locks Primary showing another account while another operator looks at it, and recommends Linked device', () => {
    const result = choices({ deviceWindow: window('b', 1, true) });
    expect(result.primary).toMatchObject({ view: false, interact: false, reason: 'display-in-use' });
    expect(result.recommended).toBe('web');
  });

  it('locks Primary for interacting while another operator acts on this account there, and lets the operator watch', () => {
    const result = choices({ deviceWindow: window('a', 1, true, true) });
    expect(result.primary).toMatchObject({ open: true, view: true, interact: false, reason: 'display-controlled' });
    expect(result.recommended).toBe('web');
    // With Linked device full, the operator still watches Primary.
    const full = choices({ deviceWindow: window('a', 1, true, true), webWindows: [window('c', 1, true)] });
    expect(full.recommended).toBe('primary-device');
    expect(full.primary.interact).toBe(false);
  });

  it('keeps Primary open to act on when another operator only watches this account there', () => {
    const result = choices({ deviceWindow: window('a', 1, true) });
    expect(result.primary).toMatchObject({ open: true, view: true, interact: true });
    expect(result.recommended).toBe('primary-device');
  });

  it('prefers a free Linked device to the asking operator\'s own Primary window, which gives way only when nothing is free', () => {
    expect(choices({ deviceWindow: window('b', 1, false) })).toMatchObject({ recommended: 'web' });
    const full = choices({ deviceWindow: window('b', 1, false), webWindows: [window('c', 1, true)] });
    expect(full).toMatchObject({ recommended: 'primary-device', primary: { reclaim: 'b', displaces: true } });
  });

  it('never closes a window another operator looks at', () => {
    const result = choices({ deviceWindow: window('b', 1, true), webWindows: [window('c', 2, true)] });
    expect(result).toMatchObject({ recommended: null, primary: { reason: 'display-in-use' }, linkedDevice: { reason: 'web-full' } });
  });

  it('reuses a Linked device window nobody has open, then one only the asking operator looks at', () => {
    expect(choices({ deviceWindow: window('b', 1, true), webWindows: [window('c', 0, false)] }).linkedDevice)
      .toMatchObject({ interact: true, reclaim: 'c', displaces: false });
    expect(choices({ deviceWindow: window('b', 1, true), webWindows: [window('c', 1, false)] }).linkedDevice)
      .toMatchObject({ interact: true, reclaim: 'c', displaces: true });
  });

  it('joins this account\'s open Linked device window whatever the cap', () => {
    expect(choices({ webWindows: [window('a', 1, true)] }).linkedDevice).toMatchObject({ open: true, view: true, interact: true, reclaim: null });
  });

  it('refuses Primary while a device step holds the device, even when Linked device is full (user 12-06)', () => {
    expect(choices({ deviceBusy: true })).toMatchObject({ recommended: 'web', primary: { view: false, interact: false, reason: 'device-busy' } });
    expect(choices({ deviceBusy: true, deviceWindow: window('a', 1, false) }).primary).toMatchObject({ open: true, view: false, reason: 'device-busy' });
    expect(choices({ deviceBusy: true, webWindows: [window('c', 1, true)] }).recommended).toBe(null);
  });

  it('refuses Linked device for a device account whose workspace is not linked', () => {
    expect(choices({ deviceWindow: window('b', 1, true), webUsable: false })).toMatchObject({ recommended: null, linkedDevice: { reason: 'web-unavailable' } });
  });

  it('keeps Linked device for an account the device does not hold', () => {
    const result = choices({ deviceOffersAccount: false });
    expect(result).toMatchObject({ recommended: 'web', primary: { view: false, reason: 'device-unavailable' } });
    expect(choices({ deviceOffersAccount: false, webWindows: [window('c', 1, true)] }).recommended).toBeNull();
  });

  it('uses more Linked device windows when the install allows them', () => {
    expect(choices({ deviceWindow: window('b', 1, true), webWindows: [window('c', 1, true)], webWindowCap: 2 }).recommended).toBe('web');
  });

  it('opens where the operator asks, and automatic retries never displace anyone', () => {
    const own = choices({ deviceWindow: window('b', 1, false), webWindows: [window('c', 1, true)] });
    expect(chosenDisplay(own, 'auto')).toBe('primary-device');
    expect(chosenDisplay(own, 'auto', false)).toBeNull();
    expect(chosenDisplay(own, 'web')).toBeNull();
    const watched = choices({ deviceWindow: window('a', 1, true, true) });
    expect(chosenDisplay(watched, 'primary-device')).toBe('primary-device');
    expect(chosenDisplay(watched, 'auto')).toBe('web');
    expect(chosenDisplay(choices({ deviceOffersAccount: false }), 'primary-device')).toBeNull();
  });

  it('names the account on Primary, says why the operator waits, and never says phone', () => {
    for (const reason of ['device-unavailable', 'display-in-use', 'display-controlled', 'web-unavailable', 'web-full'] as const) {
      expect(choiceRefusal(reason, 'Bot B')).not.toMatch(/phone/i);
    }
    expect(choiceRefusal('display-in-use', 'Bot B')).toBe('Primary shows Bot B for another operator.');
    expect(waitingNotice(choices({ deviceWindow: window('b', 1, true), webWindows: [window('c', 1, true)] }), 'Bot B'))
      .toBe('Primary shows Bot B for another operator. Every Linked device window is in use by other operators. WhatsApp Remote opens when a window is free.');
  });
});
