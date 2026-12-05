import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlowEngine } from './flowEngine';

// Set only by the host while constructing an installed plugin's context.
export const pluginFlowOwner = new AsyncLocalStorage<string>();

// Each plugin sees one engine object for the life of the engine, whichever context (commands, hooks, jobs) hands it
// over. Plugins key their own once-only registrations (such as a flow definition resolver) on that object; a new
// wrapper per context registered them again, and the engine refused the overlapping prefix.
const scopedEngines = new WeakMap<FlowEngine, Map<string, FlowEngine>>();

export function scopedFlowEngine(engine: FlowEngine, pluginId: string): FlowEngine {
  let byPlugin = scopedEngines.get(engine);
  if (!byPlugin) scopedEngines.set(engine, (byPlugin = new Map()));
  const existing = byPlugin.get(pluginId);
  if (existing) return existing;
  const scoped = new Proxy(engine, {
    get(target, key) {
      const method = Reflect.get(target, key, target);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => pluginFlowOwner.run(pluginId, () => Reflect.apply(method, target, args));
    }
  });
  byPlugin.set(pluginId, scoped);
  return scoped;
}
