import { describe, expect, it } from 'vitest';
import { planRemoteMouse, WHATSAPP_CLICK_MIN_MS, type RemoteMouseState } from '../src/platform/operatorConsole/whatsappWebMouse';

const idle: RemoteMouseState = { buttons: 0, pressedAt: 0, ignorePressUntil: 0 };

describe('remote mouse clicks', () => {
  it('forwards a hover when nothing is pressed', () => {
    const planned = planRemoteMouse(idle, { type: 'move', button: 'none', buttons: 0 }, 1000);
    expect(planned.events).toEqual([{ type: 'mouseMoved', button: 'none', buttons: 0, clickCount: 0, waitBefore: 0 }]);
    expect(planned.state.buttons).toBe(0);
  });

  it('drops a hover that would release the button before the click', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'move', button: 'none', buttons: 0 }, 1005);
    expect(planned.events).toEqual([]);
    expect(planned.state).toEqual(held);
  });

  it('still forwards movement while the button is held', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'move', button: 'left', buttons: 1 }, 1020);
    expect(planned.events).toEqual([{ type: 'mouseMoved', button: 'left', buttons: 1, clickCount: 0, waitBefore: 0 }]);
    expect(planned.state.pressedAt).toBe(1000);
  });

  it('holds a fast release long enough for WhatsApp to open the row', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'up', button: 'left', buttons: 0, clickCount: 1 }, 1005);
    expect(planned.events).toEqual([{
      type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, waitBefore: WHATSAPP_CLICK_MIN_MS - 5
    }]);
    expect(planned.state.buttons).toBe(0);
  });

  it('does not delay a release that was already held', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'up', button: 'left', buttons: 1, clickCount: 1 }, 1000 + WHATSAPP_CLICK_MIN_MS + 30);
    expect(planned.events[0]).toMatchObject({ type: 'mouseReleased', buttons: 0, waitBefore: 0 });
  });

  it('releases a stuck button before the next press', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1500);
    expect(planned.events.map(event => event.type)).toEqual(['mouseReleased', 'mousePressed']);
    expect(planned.state.buttons).toBe(1);
  });

  it('releases a stuck button before the next press', () => {
    const held = planRemoteMouse(idle, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1000).state;
    const planned = planRemoteMouse(held, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 1500);
    expect(planned.events.map(event => event.type)).toEqual(['mouseReleased', 'mousePressed']);
    expect(planned.state.buttons).toBe(1);
  });

  it('turns a release that arrives before the press into one click and ignores the late press', () => {
    const planned = planRemoteMouse(idle, { type: 'up', button: 'left', buttons: 0, clickCount: 1 }, 2000);
    expect(planned.events.map(event => event.type)).toEqual(['mousePressed', 'mouseReleased']);
    expect(planned.events[1]?.waitBefore).toBe(WHATSAPP_CLICK_MIN_MS);
    expect(planned.state.buttons).toBe(0);
    const late = planRemoteMouse(planned.state, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 2100);
    expect(late.events).toEqual([]);
    const next = planRemoteMouse(planned.state, { type: 'down', button: 'left', buttons: 1, clickCount: 1 }, 2000 + 250);
    expect(next.events[0]?.type).toBe('mousePressed');
  });
});
