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

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceReference: 'ref-1'
    });

    expect(seenAuthState).toEqual([{ exists: false }]);
    expect(existsSync(authPath)).toBe(true);
  });

  it('clears registered Baileys auth when explicitly relinking a non-ready provider', async () => {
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

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceReference: 'ref-1'
    });

    expect(seenAuthState).toEqual([{ exists: false }]);
    const savedCreds = JSON.parse(readFileSync(path.join(authPath, 'creds.json'), 'utf8')) as Record<string, unknown>;
    expect(savedCreds.registered).not.toBe(true);
    expect(savedCreds).toMatchObject({ pairingCode: 'ABCD1234' });
  });

  it('clears registered Baileys auth before QR relinking', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => fakeBaileysModule([])
    });

    await adapter.prepareLink();

    expect(existsSync(authPath)).toBe(true);
    expect(existsSync(path.join(authPath, 'creds.json'))).toBe(false);
  });

  it('emits QR code matrices for operator-console rendering', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => fakeBaileysModule([])
    });
    const onQrCode = vi.fn();

    await adapter.start({ onQrCode });

    expect(onQrCode).toHaveBeenCalledWith(expect.objectContaining({
      value: 'qr-for-pairing',
      matrix: expect.arrayContaining([expect.any(String)])
    }));
  });

  it('starts Baileys with the latest WhatsApp Web version when available', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const fetchLatestWaWebVersion = vi.fn(async () => ({
      version: [2, 3000, 999999999] as [number, number, number],
      isLatest: true
    }));
    const baileys = fakeBaileysModule([], { fetchLatestWaWebVersion });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});

    expect(fetchLatestWaWebVersion).toHaveBeenCalledWith(expect.objectContaining({
      signal: expect.any(AbortSignal)
    }));
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledWith(expect.objectContaining({
      version: [2, 3000, 999999999]
    }));
  });

  it('restarts a registered Baileys socket after a restart-required close', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{
          connection: 'close',
          lastDisconnect: {
            error: Object.assign(new Error('Stream Errored (restart required)'), {
              output: { statusCode: 515 }
            })
          }
        }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onDisconnected = vi.fn();
    const onReady = vi.fn();

    await adapter.start({ onDisconnected, onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);

    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
    expect(onDisconnected).toHaveBeenCalledWith('Baileys requested a post-pairing socket restart.');
    expect(onReady).toHaveBeenCalledWith('351111111111@c.us');
  });

  it('clears registered auth before relinking a connected but non-ready provider', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState, {
      connectionUpdates: [
        { connection: 'connecting' },
        { qr: 'qr-for-pairing' }
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceReference: 'ref-1'
    });

    expect(seenAuthState).toEqual([
      { exists: true, registered: true },
      { exists: false }
    ]);
    const savedCreds = JSON.parse(readFileSync(path.join(authPath, 'creds.json'), 'utf8')) as Record<string, unknown>;
    expect(savedCreds.registered).not.toBe(true);
    expect(savedCreds).toMatchObject({ pairingCode: 'ABCD1234' });
  });

  it('does not return a locally persisted code after a Baileys connection-closed error', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState, {
      async query() {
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

    await expect(adapter.requestPairingCode('+351 912 345 678')).rejects.toThrow(
      'Baileys connection closed before WhatsApp accepted the pairing code'
    );

    expect(onPairingCode).not.toHaveBeenCalled();
    expect(existsSync(path.join(authPath, 'creds.json'))).toBe(false);
  });

  it('rejects a Baileys pairing code when WhatsApp does not return a pairing reference', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      async query() {
        return { tag: 'iq', attrs: {}, content: [] };
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onPairingCode = vi.fn();
    await adapter.start({ onPairingCode });

    await expect(adapter.requestPairingCode('+351 912 345 678')).rejects.toThrow(
      'pairing reference'
    );

    expect(onPairingCode).not.toHaveBeenCalled();
  });

  it('asks WhatsApp to show a push notification for Baileys pairing by default', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const query = vi.fn(async () => acknowledgedPairingResponse());
    const baileys = fakeBaileysModule([], { query });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.requestPairingCode('+351 912 345 678');

    const queryCalls = query.mock.calls as unknown as Array<[unknown, unknown?]>;
    const registrationNode = (queryCalls[0]?.[0] as {
      content?: Array<{ tag?: string; content?: Array<{ tag?: string; content?: unknown }> }>;
    }).content?.[0];
    const registrationChildren = registrationNode?.content ?? [];
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: 'iq',
        attrs: expect.objectContaining({ xmlns: 'md', type: 'set' }),
        content: [
          expect.objectContaining({
            tag: 'link_code_companion_reg',
            attrs: expect.objectContaining({
              jid: '351912345678@s.whatsapp.net',
              should_show_push_notification: 'true'
            })
          })
        ]
      }),
      30000
    );
    expect(registrationChildren).toContainEqual(expect.objectContaining({
      tag: 'companion_platform_id',
      content: '1'
    }));
    expect(registrationChildren).toContainEqual(expect.objectContaining({
      tag: 'companion_platform_display',
      content: 'Chrome (Ubuntu)'
    }));
    expect(registrationChildren).toContainEqual(expect.objectContaining({
      tag: 'link_code_pairing_nonce',
      content: '0'
    }));
    const wrappedKey = registrationChildren.find((child) => child.tag === 'link_code_pairing_wrapped_companion_ephemeral_pub')?.content;
    expect(Buffer.isBuffer(wrappedKey)).toBe(true);
    expect((wrappedKey as Buffer).length).toBe(80);
  });
});

function fakeBaileysModule(
  seenAuthState: Array<{ exists: boolean; registered?: unknown }>,
  options: {
    connectionUpdates?: unknown[] | unknown[][] | undefined;
    query?: (node: unknown) => Promise<unknown>;
    fetchLatestWaWebVersion?: () => Promise<{ version: [number, number, number]; isLatest: boolean; error?: unknown }>;
  } = {}
) {
  const connectionUpdates = options.connectionUpdates ?? [{ qr: 'qr-for-pairing' }];
  let socketStartCount = 0;
  return {
    Browsers: {
      ubuntu: vi.fn(() => ['Ubuntu', 'Chrome', '110'])
    },
    Curve: {
      generateKeyPair: vi.fn(() => ({
        public: Buffer.alloc(32, 1),
        private: Buffer.alloc(32, 2)
      }))
    },
    useMultiFileAuthState: vi.fn(async (authPath: string) => {
      mkdirSync(authPath, { recursive: true });
      const credsPath = path.join(authPath, 'creds.json');
      let creds: Record<string, unknown>;
      if (existsSync(credsPath)) {
        creds = JSON.parse(readFileSync(credsPath, 'utf8')) as Record<string, unknown>;
        seenAuthState.push({ exists: true, registered: creds.registered });
      } else {
        creds = {};
        seenAuthState.push({ exists: false });
      }
      const state = {
        creds: {
          noiseKey: { public: Buffer.from('noise-key') },
          pairingEphemeralKeyPair: { public: Buffer.from('ephemeral-key') },
          ...creds
        }
      };
      return {
        state,
        saveCreds: vi.fn(async () => {
          writeFileSync(credsPath, JSON.stringify(state.creds));
        })
      };
    }),
    makeWASocket: vi.fn((config: { auth: { creds: Record<string, unknown> } }) => {
      const updates = connectionUpdatesForStart(connectionUpdates, socketStartCount++);
      return {
        authState: config.auth,
        user: { id: '351111111111:1@s.whatsapp.net' },
        ev: {
          on: vi.fn((event: string, listener: (value: unknown) => void) => {
            if (event === 'connection.update') {
              for (const update of updates) {
                listener(update);
              }
            }
          }),
          emit: vi.fn()
        },
        end: vi.fn(async () => undefined),
        waitForSocketOpen: vi.fn(async () => undefined),
        generateMessageTag: vi.fn(() => 'tag-1'),
        query: vi.fn(options.query ?? (async () => acknowledgedPairingResponse()))
      };
    }),
    fetchLatestWaWebVersion: vi.fn(options.fetchLatestWaWebVersion ?? (async () => ({
      version: [2, 3000, 1035194821],
      isLatest: true
    }))),
    bytesToCrockford: vi.fn(() => 'ABCD1234'),
    jidEncode: vi.fn((phoneNumber: string, server: string) => `${phoneNumber}@${server}`),
    S_WHATSAPP_NET: '@s.whatsapp.net',
    getCompanionPlatformId: vi.fn(() => '1'),
    derivePairingCodeKey: vi.fn(async () => Buffer.alloc(32)),
    aesEncryptCTR: vi.fn((plaintext: Buffer | Uint8Array) => Buffer.alloc(Buffer.from(plaintext).length, 3)),
    getBinaryNodeChild: vi.fn((node: { content?: unknown }, tag: string) => {
      return Array.isArray(node.content)
        ? node.content.find((child) => typeof child === 'object' && child && (child as { tag?: unknown }).tag === tag)
        : undefined;
    })
  } as never;
}

function connectionUpdatesForStart(connectionUpdates: unknown[] | unknown[][], startIndex: number): unknown[] {
  const first = connectionUpdates[0];
  return Array.isArray(first)
    ? (connectionUpdates as unknown[][])[startIndex] ?? []
    : connectionUpdates as unknown[];
}

async function waitUntil(check: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition.');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function acknowledgedPairingResponse() {
  return {
    tag: 'iq',
    attrs: {},
    content: [
      {
        tag: 'link_code_companion_reg',
        attrs: {},
        content: [
          {
            tag: 'link_code_pairing_ref',
            attrs: {},
            content: Buffer.from('ref-1')
          }
        ]
      }
    ]
  };
}
