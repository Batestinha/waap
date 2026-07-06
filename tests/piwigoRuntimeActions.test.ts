import { describe, expect, it, vi } from 'vitest';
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
    expect(payload.text).toContain('Piwigo code: 123456');
    expect(payload.text).toContain('trust this device');
    expect(payload.text).toContain('Account: Ana');
    expect(payload.text).toContain('Device: Portatil');
    expect(payload.text).toContain('Request: 203.0.113.9 / Portugal');
  });

  it('uses the scoped Piwigo translator for auth codes', async () => {
    const transport = new MockTransportAdapter();
    const translatorForIdentity = vi.fn(async (_wid: string, scopeId?: string | undefined) => (
      key: string,
      params: Record<string, unknown> = {}
    ) => {
      if (key === 'official.piwigo-gallery.authCode.header') return `Codigo ${params.code}`;
      if (key === 'official.piwigo-gallery.authCode.loginOtp') return `Entrar ${scopeId}`;
      if (key === 'official.piwigo-gallery.authCode.expires') return `Expira ${params.minutes}`;
      if (key === 'official.piwigo-gallery.authCode.ignore') return 'Ignora';
      return key;
    });
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore(),
      i18n: { translatorForIdentity }
    });

    await actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: '123456',
      expiresInMinutes: 7,
      scopeId: 'scope-pt'
    });

    expect(translatorForIdentity).toHaveBeenCalledWith('351910000000@c.us', 'scope-pt');
    const payload = transport.sentMessages[0]?.payload as { text: string };
    expect(payload.text).toContain('Codigo 123456');
    expect(payload.text).toContain('Entrar scope-pt');
    expect(payload.text).toContain('Expira 7');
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
