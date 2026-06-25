import { describe, expect, it } from 'vitest';
import { PiwigoRuntimeActions } from '../src/runtime/botProfile/piwigoRuntimeActions';
import { MockTransportAdapter } from '../src/platform/transport/transportTypes';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('Piwigo runtime actions', () => {
  it('sends Piwigo auth codes to WhatsApp', async () => {
    const transport = new MockTransportAdapter();
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore()
    });

    await expect(actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@C.US',
      purpose: 'trusted_device',
      code: '123456',
      username: 'Ana',
      expiresInMinutes: 10,
      ip: '203.0.113.9',
      location: 'Portugal',
      deviceName: 'Portatil'
    })).resolves.toEqual({
      sent: true,
      whatsappJid: '351910000000@c.us',
      purpose: 'trusted_device'
    });

    expect(actions.handles('piwigo.authCode.send')).toBe(true);
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]).toMatchObject({
      chatId: '351910000000@c.us',
      kind: 'text'
    });
    const payload = transport.sentMessages[0]?.payload as { text: string };
    expect(payload.text).toContain('Codigo Piwigo: 123456');
    expect(payload.text).toContain('confiar neste dispositivo');
    expect(payload.text).toContain('Conta: Ana');
    expect(payload.text).toContain('Dispositivo: Portatil');
    expect(payload.text).toContain('Pedido: 203.0.113.9 / Portugal');
  });

  it('rejects malformed Piwigo auth codes before sending', async () => {
    const transport = new MockTransportAdapter();
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore()
    });

    await expect(actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: 'abc123'
    })).rejects.toThrow();

    expect(transport.sentMessages).toHaveLength(0);
  });
});
