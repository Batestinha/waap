import { describe, expect, it, vi } from 'vitest';
import { operatorChatControlsForStatus, operatorGroupCapabilities } from '../src/platform/operatorConsole/whatsappOperations';
import { TransportGroupNotFoundError } from '../src/platform/transport/transportErrors';
import type { TransportStatusSnapshot } from '../src/platform/transport/transportTypes';

describe('account-specific WhatsApp controls', () => {
  it('keeps local chat controls available after group deactivation without granting group permissions', async () => {
    const transport = { getGroupCapabilities: vi.fn().mockRejectedValue(new TransportGroupNotFoundError('Gone')) };
    const group = await operatorGroupCapabilities(transport, 'fixture@g.us');
    expect(group).not.toBeNull();
    expect(Object.values(group!)).toEqual(expect.arrayContaining([false]));
    expect(Object.values(group!).every(value => value === false)).toBe(true);
    expect(operatorChatControlsForStatus(undefined, () => true).some(control => control.id === 'delete')).toBe(true);
  });

  it('propagates connection failures instead of treating them as group absence', async () => {
    const failure = new Error('Connection unavailable');
    await expect(operatorGroupCapabilities({ getGroupCapabilities: vi.fn().mockRejectedValue(failure) }, 'fixture@g.us')).rejects.toBe(failure);
  });

  it('does not query group permissions for private conversations', async () => {
    const transport = { getGroupCapabilities: vi.fn() };
    await expect(operatorGroupCapabilities(transport, 'fixture@lid')).resolves.toBeNull();
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
  });
  it.each([true, false, undefined])('requires positive business-account evidence for labels (%s)', (chatLabels) => {
    const status: TransportStatusSnapshot = { mode: 'hybrid', fallbackActive: false, components: [{
      providerId: 'web', role: 'feature', state: 'ready', ready: true, connected: true,
      ...(chatLabels === undefined ? {} : { accountFeatures: { chatLabels } })
    }] };
    const controls = operatorChatControlsForStatus(status, () => true);
    const labels = controls.find(control => control.id === 'labels');
    expect(labels && 'availability' in labels && labels.availability.enabled).toBe(chatLabels === true);
    expect(controls.some(control => control.id === 'message:forward')).toBe(true);
  });

  it('keeps transport-owned operations filtered when the provider is unavailable', () => {
    const controls = operatorChatControlsForStatus(undefined, () => false);
    expect(controls.some(control => control.id === 'message:forward')).toBe(false);
    const labels = controls.find(control => control.id === 'labels');
    expect(labels && 'availability' in labels && labels.availability.enabled).toBe(false);
  });
});
