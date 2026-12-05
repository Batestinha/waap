import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlowEngine } from './flowEngine';

// Set only by the host while constructing an installed plugin's context.
export const pluginFlowOwner = new AsyncLocalStorage<string>();
export function scopedFlowEngine(engine: FlowEngine, pluginId: string): FlowEngine {
  return new Proxy(engine, {
    get(target, key) {
      const method = Reflect.get(target, key, target);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => pluginFlowOwner.run(pluginId, () => Reflect.apply(method, target, args));
    }
  });
}
