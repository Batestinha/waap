import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BaileysAdapter } from '../../src/platform/transport/baileysAdapter';

describe('BaileysAdapter', () => {
  it('clears unregistered auth state before requesting a fresh pairing code', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      pairingCode: 'STALE',
      registered: false
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toBe('ABCD1234');

    expect(seenAuthState).toEqual([{ exists: false }]);
    expect(existsSync(authPath)).toBe(true);
  });

  it('preserves registered auth state before pairing-code requests', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toBe('ABCD1234');

    expect(seenAuthState).toEqual([{ exists: true, registered: true }]);
    expect(JSON.parse(readFileSync(path.join(authPath, 'creds.json'), 'utf8'))).toMatchObject({
      registered: true
    });
  });

  it('returns a pairing code persisted before a Baileys connection-closed error', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState, {
      async requestPairingCode() {
        writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
          pairingCode: 'WXYZ1234',
          registered: false
        }));
        throw new Error('Connection Closed');
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onPairingCode = vi.fn();
    await adapter.start({ onPairingCode });

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toBe('WXYZ1234');

    expect(onPairingCode).toHaveBeenCalledWith('WXYZ1234', 'baileys');
  });
});

function fakeBaileysModule(
  seenAuthState: Array<{ exists: boolean; registered?: unknown }>,
  options: { requestPairingCode?: (phoneNumber: string) => Promise<string> } = {}
) {
  return {
    Browsers: {
      ubuntu: vi.fn(() => ['Ubuntu', 'Chrome', '110'])
    },
    useMultiFileAuthState: vi.fn(async (authPath: string) => {
      mkdirSync(authPath, { recursive: true });
      const credsPath = path.join(authPath, 'creds.json');
      if (existsSync(credsPath)) {
        const creds = JSON.parse(readFileSync(credsPath, 'utf8')) as Record<string, unknown>;
        seenAuthState.push({ exists: true, registered: creds.registered });
        return { state: { creds }, saveCreds: vi.fn(async () => undefined) };
      }
      seenAuthState.push({ exists: false });
      return { state: { creds: {} }, saveCreds: vi.fn(async () => undefined) };
    }),
    makeWASocket: vi.fn(() => ({
      ev: { on: vi.fn() },
      end: vi.fn(async () => undefined),
      requestPairingCode: vi.fn(options.requestPairingCode ?? (async () => 'ABCD1234'))
    }))
  } as never;
}
