/**
 * Tells the open chat's reader that a message is on its way, so it checks at
 * once instead of at its idle cadence (up to a minute). The composer notifies
 * it when a send is queued; waap archives a sent message within about a second.
 */
// The shared archive reader's arrivalSignal feature takes any { subscribe } of this shape.
export interface ArrivalSignal {
  subscribe: (listener: () => void) => () => void;
  notify: () => void;
  subscribeDelivery: (listener: (messageId?: string) => void) => () => void;
  notifyDelivery: (messageId?: string) => void;
  subscribeAvatars: (listener: () => void) => () => void;
  notifyAvatars: () => void;
}

export function createArrivalSignal(): ArrivalSignal {
  const listeners = new Set<() => void>();
  const deliveryListeners = new Set<(messageId?: string) => void>();
  const avatarListeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeDelivery(listener) {
      deliveryListeners.add(listener);
      return () => { deliveryListeners.delete(listener); };
    },
    subscribeAvatars(listener) {
      avatarListeners.add(listener);
      return () => { avatarListeners.delete(listener); };
    },
    notifyAvatars() {
      for (const listener of [...avatarListeners]) listener();
    },
    notifyDelivery(messageId) {
      for (const listener of [...deliveryListeners]) listener(messageId);
    },
    notify() {
      for (const listener of [...listeners]) listener();
    }
  };
}
