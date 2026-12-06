import { describe, expect, it } from 'vitest';
import { placeWindow, placementRefusal, type OpenWindow, type PlacementInput } from '../src/platform/operatorConsole/viewerPlacement';

const window = (whatsAppSessionId: string, viewers: number, othersWatching: boolean): OpenWindow => ({ whatsAppSessionId, viewers, othersWatching });
const base: PlacementInput = {
  deviceOffersAccount: true, deviceBusy: false, deviceHolder: null,
  webUsable: true, webWindows: [], webWindowCap: 1, preference: 'auto'
};
const place = (patch: Partial<PlacementInput>) => placeWindow({ ...base, ...patch });

describe('where the console opens an account window', () => {
  it('uses the free device display first', () => {
    expect(place({})).toEqual({ display: 'primary-device', reclaim: null });
  });

  it('takes the display from a window nobody watches', () => {
    expect(place({ deviceHolder: window('b', 0, false) })).toEqual({ display: 'primary-device', reclaim: 'b' });
  });

  it('opens WhatsApp Web beside a display another operator watches', () => {
    expect(place({ deviceHolder: window('b', 1, true) })).toEqual({ display: 'web', reclaim: null });
  });

  it('opens WhatsApp Web beside the asking operator\'s own window while a Web window is free', () => {
    expect(place({ deviceHolder: window('b', 1, false) })).toEqual({ display: 'web', reclaim: null });
  });

  it('lets the asking operator\'s own display window give way when nothing is free', () => {
    expect(place({ deviceHolder: window('b', 1, false), webWindows: [window('c', 1, true)] }))
      .toEqual({ display: 'primary-device', reclaim: 'b' });
  });

  it('never closes a window another operator watches', () => {
    expect(place({ deviceHolder: window('b', 1, true), webWindows: [window('c', 2, true)] }))
      .toEqual({ display: 'none', reason: 'display-in-use' });
  });

  it('reuses a Web window nobody watches when every Web window is open', () => {
    expect(place({ deviceHolder: window('b', 1, true), webWindows: [window('c', 0, false)] }))
      .toEqual({ display: 'web', reclaim: 'c' });
  });

  it('shows a busy device\'s account in WhatsApp Web now, and on the device when Web is full', () => {
    expect(place({ deviceBusy: true })).toEqual({ display: 'web', reclaim: null });
    expect(place({ deviceBusy: true, webWindows: [window('c', 1, true)] })).toEqual({ display: 'primary-device', reclaim: null });
  });

  it('refuses WhatsApp Web for a device account whose workspace is not linked', () => {
    expect(place({ deviceHolder: window('b', 1, true), webUsable: false })).toEqual({ display: 'none', reason: 'web-unavailable' });
  });

  it('keeps WhatsApp Web for an account the device does not hold', () => {
    expect(place({ deviceOffersAccount: false })).toEqual({ display: 'web', reclaim: null });
    expect(place({ deviceOffersAccount: false, webWindows: [window('c', 1, false)] })).toEqual({ display: 'web', reclaim: 'c' });
    expect(place({ deviceOffersAccount: false, webWindows: [window('c', 1, true)] })).toEqual({ display: 'none', reason: 'web-full' });
  });

  it('follows an operator\'s choice, or says why it cannot', () => {
    expect(place({ preference: 'web' })).toEqual({ display: 'web', reclaim: null });
    expect(place({ preference: 'web', webUsable: false })).toEqual({ display: 'none', reason: 'web-unavailable' });
    expect(place({ preference: 'primary-device', deviceOffersAccount: false })).toEqual({ display: 'none', reason: 'device-unavailable' });
    expect(place({ preference: 'primary-device', deviceHolder: window('b', 1, true) })).toEqual({ display: 'none', reason: 'display-in-use' });
    expect(place({ preference: 'primary-device', deviceHolder: window('b', 1, false) })).toEqual({ display: 'primary-device', reclaim: 'b' });
  });

  it('uses more Web windows when the install allows them', () => {
    expect(place({ deviceHolder: window('b', 1, true), webWindows: [window('c', 1, true)], webWindowCap: 2 }))
      .toEqual({ display: 'web', reclaim: null });
  });

  it('names the account on the display in a refusal, and never says phone', () => {
    for (const reason of ['display-in-use', 'device-unavailable', 'web-unavailable', 'web-full'] as const) {
      const text = placementRefusal(reason, 'Bot B');
      expect(text).not.toMatch(/phone/i);
      if (reason === 'display-in-use' || reason === 'web-unavailable') expect(text).toContain('Bot B');
    }
  });
});
