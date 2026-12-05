import { describe, expect, it } from 'vitest';
import { pluginFlowOwner, scopedFlowEngine } from '../src/adminBot/flows/pluginFlowOwner';
import type { FlowEngine } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinitionResolverRegistration } from '../packages/plugin-sdk/src/flow-engine';

function fakeEngine() {
  const registered: Array<{ prefix: string; owner: string | undefined }> = [];
  const engine = {
    registerDefinitionResolver(registration: FlowDefinitionResolverRegistration) {
      if (registered.some((r) => r.prefix === registration.flowTypePrefix))
        throw new Error(`Flow definition resolver prefix "${registration.flowTypePrefix}" overlaps.`);
      registered.push({ prefix: registration.flowTypePrefix, owner: pluginFlowOwner.getStore() });
    }
  } as unknown as FlowEngine;
  return { engine, registered };
}

describe('scopedFlowEngine', () => {
  it('gives a plugin the same engine object in every context', () => {
    const { engine } = fakeEngine();
    const commands = scopedFlowEngine(engine, 'official.event-manager');
    const hooks = scopedFlowEngine(engine, 'official.event-manager');
    expect(hooks).toBe(commands);
    expect(scopedFlowEngine(engine, 'official.poll-assistant')).not.toBe(commands);
    expect(scopedFlowEngine(fakeEngine().engine, 'official.event-manager')).not.toBe(commands);
  });

  it('lets a plugin register a resolver once from its command and hook contexts', () => {
    // Event Manager registers its publish flow from commands and from hooks, once per engine object.
    const { engine, registered } = fakeEngine();
    const registrations = new WeakSet<object>();
    const registerOnce = (scoped: FlowEngine) => {
      if (registrations.has(scoped)) return;
      registrations.add(scoped);
      scoped.registerDefinitionResolver({
        ownerId: 'official.event-manager',
        flowTypePrefix: 'official.event-manager.publish.',
        resolve: async () => undefined
      });
    };
    registerOnce(scopedFlowEngine(engine, 'official.event-manager'));
    expect(() => registerOnce(scopedFlowEngine(engine, 'official.event-manager'))).not.toThrow();
    expect(registered).toEqual([{ prefix: 'official.event-manager.publish.', owner: 'official.event-manager' }]);
  });
});
