import { describe, expect, it } from 'vitest';
import { operatorChatControlsForStatus } from '../src/platform/operatorConsole/whatsappOperations';
import type { TransportStatusSnapshot } from '../src/platform/transport/transportTypes';

describe('account-specific WhatsApp controls', () => {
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
