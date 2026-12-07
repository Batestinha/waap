import { describe, expect, it, vi } from 'vitest';
import { createArrivalSignal } from './arrivalSignal';

describe('composer arrival signal', () => {
  it('reaches the current reader only, and a reader may unsubscribe while notified', () => {
    const signal = createArrivalSignal();
    const previousChat = vi.fn(), openChat = vi.fn();
    const stopPrevious = signal.subscribe(previousChat);
    stopPrevious();
    let stopOpen = () => {};
    stopOpen = signal.subscribe(() => { openChat(); stopOpen(); });
    signal.notify(); signal.notify();
    expect(previousChat).not.toHaveBeenCalled();
    expect(openChat).toHaveBeenCalledTimes(1);
  });
});
