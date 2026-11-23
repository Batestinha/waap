/** WhatsApp opens a chat from a finished click. Two forwarded sequences never
 * finish one: a hover with no buttons after the press makes Chromium release
 * the button without a click, and a release with no held time (or that arrives
 * before the press) never activates the row. The row only highlights. */

export const WHATSAPP_CLICK_MIN_MS = 40;
const LATE_PRESS_MS = 250;

export interface RemoteMouseState {
  buttons: number;
  pressedAt: number;
  ignorePressUntil: number;
}

export interface RemoteMouseEvent {
  type: 'mousePressed' | 'mouseReleased' | 'mouseMoved';
  button: 'none' | 'left' | 'middle' | 'right';
  buttons: number;
  clickCount: number;
  /** Milliseconds to wait before this event so a click has a real hold. */
  waitBefore: number;
}

export function planRemoteMouse(
  state: RemoteMouseState,
  input: { type?: string | undefined; button?: RemoteMouseEvent['button'] | undefined; buttons?: number | undefined; clickCount?: number | undefined },
  now: number
): { state: RemoteMouseState; events: RemoteMouseEvent[] } {
  const reportedButtons = input.buttons ?? 0;
  const type: RemoteMouseEvent['type'] = input.type === 'down' ? 'mousePressed' : input.type === 'up' ? 'mouseReleased' : 'mouseMoved';
  const button = input.button ?? (type === 'mouseMoved' && reportedButtons === 0 ? 'none' : 'left');
  if (type === 'mouseMoved' && reportedButtons === 0 && state.buttons !== 0) return { state, events: [] };
  if (type === 'mousePressed' && now < state.ignorePressUntil) return { state, events: [] };

  const events: RemoteMouseEvent[] = [];
  let next: RemoteMouseState = { ...state };
  // A press that never received its release would swallow every later click.
  if (type === 'mousePressed' && next.buttons !== 0) {
    events.push({ type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, waitBefore: 0 });
    next = { buttons: 0, pressedAt: 0, ignorePressUntil: next.ignorePressUntil };
  }
  if (type === 'mouseReleased' && next.buttons === 0 && button !== 'none') {
    events.push({ type: 'mousePressed', button, buttons: buttonBit(button), clickCount: input.clickCount || 1, waitBefore: 0 });
    next = { buttons: buttonBit(button), pressedAt: now, ignorePressUntil: now + LATE_PRESS_MS };
  }
  const clickCount = input.clickCount ?? (type === 'mouseMoved' ? 0 : 1);
  const buttons = type === 'mouseReleased'
    ? reportedButtons & ~buttonBit(button === 'none' ? 'left' : button)
    : type === 'mousePressed' ? (reportedButtons || buttonBit(button)) : reportedButtons;
  const waitBefore = type === 'mouseReleased' && next.pressedAt ? Math.max(0, WHATSAPP_CLICK_MIN_MS - (now - next.pressedAt)) : 0;
  events.push({
    type,
    button: type === 'mouseReleased' && button === 'none' ? 'left' : button,
    buttons,
    clickCount,
    waitBefore
  });
  if (type === 'mousePressed') next = { buttons, pressedAt: now, ignorePressUntil: next.ignorePressUntil };
  else if (type === 'mouseReleased') next = { buttons: 0, pressedAt: 0, ignorePressUntil: next.ignorePressUntil };
  else next = { ...next, buttons };
  return { state: next, events };
}

function buttonBit(button: RemoteMouseEvent['button']): number {
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}
