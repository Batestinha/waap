import { describe, expect, it } from 'vitest';
import { botSendOriginForPlugin, withBotSendOrigin } from '../src/platform/delivery/sendOrigin';
import { pluginQueuePriorityDescriptors } from '../src/platform/operatorConsole/controlCatalog/pluginQueuePriorityControls';
import { packageManifestToStoredManifest } from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { transportCapabilitySet } from '../src/platform/transport/capabilities';
import { grantsPluginQueuePriority, pluginQueuePriorityPath } from '../src/platform/transport/pluginQueuePriority';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PrivateMessageHeldError,
  PrivateMessageSafety
} from '../src/platform/transport/privateMessageSafety';
import { pluginQueuePriorityDeclarationSchema } from '../packages/plugin-sdk/src/manifest';
import { createTestPacedTransport } from './support/pacedTransport';
import { MockTransportAdapter } from './support/transportTypes';

const T0 = Date.UTC(2026, 11, 9, 20, 0, 0);
const GRANTED = 'example.sign-in';
const OTHER = 'example.newsletter';

function account() {
  let now = T0;
  const pace = new PrivateMessageSafety({
    accountId: 'test-account',
    store: new MemoryPrivateMessageSafetyStore(),
    // One new person at once, then one per 90 minutes.
    policy: () => ({ ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY, newPersonBurst: 1, spacingJitterMs: 0 }),
    isKnownContact: async () => false,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0
  });
  const adapter = new MockTransportAdapter();
  const transport = createTestPacedTransport([{ id: 'whatsmeow', adapter, capabilities: transportCapabilitySet(['start', 'stop', 'sendText']) }], {
    privateMessageSafety: pace,
    pluginQueuePriority: (pluginId) => pluginId === GRANTED,
    now: () => now,
    sleep: async (ms) => { now += ms; }
  });
  return { transport, adapter, advance: (ms: number) => { now += ms; } };
}

describe('plugin queue priority', () => {
  it('lets a granted plugin\'s sends skip the pace, while others wait', async () => {
    const { transport } = account();
    await withBotSendOrigin(botSendOriginForPlugin(OTHER), () => transport.sendText('first@lid', 'hello'));
    // The new-person pace is used up: another plugin's message to someone new waits (held, over 15 s away).
    await expect(withBotSendOrigin(botSendOriginForPlugin(OTHER), () => transport.sendText('second@lid', 'hello')))
      .rejects.toBeInstanceOf(PrivateMessageHeldError);
    // The granted plugin's goes now, and a second one to the same person too (sign-in code, then its explanation).
    await withBotSendOrigin(botSendOriginForPlugin(GRANTED), () => transport.sendText('third@lid', 'your code'));
    await withBotSendOrigin(botSendOriginForPlugin(GRANTED), () => transport.sendText('third@lid', 'what it is for'));
    // Without an origin (the account's own work) nothing changes.
    await expect(transport.sendText('fourth@lid', 'hello')).rejects.toBeInstanceOf(PrivateMessageHeldError);
  });

  it('reads a grant only from an explicit true at the plugin\'s path', () => {
    const setting: Record<string, unknown> = {};
    let current = setting;
    const parts = pluginQueuePriorityPath(GRANTED).split('.');
    for (const part of parts.slice(0, -1)) current = (current[part] = {}) as Record<string, unknown>;
    current[parts.at(-1)!] = true;
    expect(grantsPluginQueuePriority(setting, GRANTED)).toBe(true);
    expect(grantsPluginQueuePriority(setting, OTHER)).toBe(false);
    expect(grantsPluginQueuePriority(undefined, GRANTED)).toBe(false);
    expect(grantsPluginQueuePriority({ granted: { example: { 'sign-in': 'yes' } } }, GRANTED)).toBe(false);
  });

  it('offers the switch only to plugins that ask, off by default and confirmed', () => {
    expect(pluginQueuePriorityDescriptors({ pluginId: OTHER, name: 'Newsletter' })).toEqual([]);
    const [control] = pluginQueuePriorityDescriptors({ pluginId: GRANTED, name: 'Sign-in', queuePriority: { reason: 'Sign-in codes expire in minutes.' } });
    expect(control).toMatchObject({
      defaultValue: false,
      dangerous: true,
      confirmation: { required: true },
      storage: { kind: 'runtime-setting', key: 'transport.pluginQueuePriority', path: pluginQueuePriorityPath(GRANTED) }
    });
    expect(control!.description).toContain('Sign-in codes expire in minutes.');
  });

  it('checks the declaration and keeps it in the stored manifest', () => {
    expect(() => pluginQueuePriorityDeclarationSchema.parse({ reason: '' })).toThrow();
    expect(() => pluginQueuePriorityDeclarationSchema.parse({ reason: 'ok', extra: true })).toThrow();
    expect(packageManifestToStoredManifest({ queuePriority: { reason: 'r' } } as never)).toMatchObject({ queuePriority: { reason: 'r' } });
    expect(packageManifestToStoredManifest({} as never)).not.toHaveProperty('queuePriority');
  });
});
