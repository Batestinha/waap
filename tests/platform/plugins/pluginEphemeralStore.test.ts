import { describe, expect, it } from 'vitest';
import { MemoryPluginEphemeralStore } from '../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';

describe('MemoryPluginEphemeralStore', () => {
  it('stores, increments, and deletes values', async () => {
    const store = new MemoryPluginEphemeralStore('test.plugin');

    await store.set('key', { value: 1 });
    await expect(store.get('key')).resolves.toEqual({ value: 1 });
    await expect(store.increment('count')).resolves.toBe(1);
    await expect(store.increment('count')).resolves.toBe(2);
    await expect(store.delete('key')).resolves.toBe(1);
    await expect(store.get('key')).resolves.toBeUndefined();
  });

  it('namespaces values by plugin id', async () => {
    const left = new MemoryPluginEphemeralStore('left.plugin');
    const right = new MemoryPluginEphemeralStore('right.plugin');

    await left.set('shared', 'left');
    await right.set('shared', 'right');

    await expect(left.get('shared')).resolves.toBe('left');
    await expect(right.get('shared')).resolves.toBe('right');
  });
});
