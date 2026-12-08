import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IdentityStatus } from '../src/platform/operatorConsole/primaryDeviceIdentities';
import { identityStatusSchema } from '../src/platform/operatorConsole/primaryDeviceIdentities';
import { EXIT_REQUESTS_DIR, exitsView, PrimaryDeviceExits, sealExitConfig, SEAL_ALG } from '../src/platform/operatorConsole/primaryDeviceExits';

const PRIVATE = 'A'.repeat(43) + '=';
const CONFIG = `[Interface]\nPrivateKey = ${PRIVATE}\nAddress = 10.64.1.2/32\nDNS = 10.64.0.1\n\n[Peer]\nPublicKey = ${'B'.repeat(42)}A=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 198.51.100.7:51820\n`;
const NOW = Date.parse('2026-12-08T18:00:00Z');

/** The host's sealing key, as silver-rabbit-net makes it: a raw X25519 pair. */
function hostKey(): { publicKey: string; open: (sealed: ReturnType<typeof sealExitConfig>, aad: string) => string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const raw = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32);
  return {
    publicKey: raw.toString('base64'),
    // As silver-rabbit-net's unseal() opens it.
    open: (sealed, aad) => {
      const epk = Buffer.from(sealed.epk, 'base64');
      const peer = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), epk]), format: 'der', type: 'spki' });
      const shared = diffieHellman({ privateKey, publicKey: peer });
      const key = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([epk, raw]), Buffer.from('silver-rabbit exit v1'), 32));
      const data = Buffer.from(sealed.ct, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString('utf8');
    }
  };
}

function report(extra: Partial<IdentityStatus> = {}): IdentityStatus {
  return identityStatusSchema.parse({
    format: 1, at: new Date(NOW).toISOString(), applied: null, problem: null,
    exits: { on: true, up: 2, free: 1, whenFull: 'refuse' },
    identities: {
      'com.whatsapp@0': { inScope: true, device: true, exit: null, direct: true, pinned: true },
      'com.whatsapp@10': { inScope: true, device: true, exit: 'lisbon-1', direct: false, pinned: false }
    },
    exitList: [
      { name: 'lisbon-1', up: true, handshakeAt: Math.floor(NOW / 1000) - 120, identities: ['com.whatsapp@10'], assigned: [], system: false, problem: null },
      { name: 'spare', up: true, handshakeAt: null, identities: [], assigned: [], system: false, problem: null }
    ],
    sealKey: null,
    keys: {},
    requests: {},
    settings: { whenFull: 'refuse', system: 'host', direct: ['com.whatsapp@0'], assign: {} },
    ...extra
  });
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A host that answers each request it finds as `answer` says (or never, for null). */
function setup(status: IdentityStatus | null, answer: ((request: Record<string, unknown>) => { ok: boolean; message: string } | null) | null = null) {
  const dir = mkdtempSync(join(tmpdir(), 'exits-'));
  dirs.push(dir);
  let clock = NOW;
  const audits: Array<{ action: string; metadataJson?: unknown }> = [];
  const seen: Array<Record<string, unknown>> = [];
  const current = { status };
  const exits = new PrimaryDeviceExits({
    channel: {
      dir,
      status: async () => {
        const folder = join(dir, EXIT_REQUESTS_DIR);
        if (current.status && answer) {
          for (const name of (() => { try { return readdirSync(folder); } catch { return []; } })().filter((file) => file.endsWith('.json'))) {
            const request = JSON.parse(readFileSync(join(folder, name), 'utf8')) as Record<string, unknown>;
            rmSync(join(folder, name));
            seen.push(request);
            const result = answer(request);
            if (result) current.status = { ...current.status, requests: { ...current.status.requests, [String(request.id)]: { ...result, at: new Date(clock).toISOString() } } };
          }
        }
        return current.status;
      }
    },
    audit: { record: async (entry: { action: string; metadataJson?: unknown }) => { audits.push(entry as never); return undefined as never; } } as never,
    log: () => undefined,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    waitMs: 10_000
  });
  return { dir, exits, audits, seen };
}

describe('exits from the console', () => {
  it('seals a config so only the host opens it, for this request', () => {
    const host = hostKey();
    const sealed = sealExitConfig(CONFIG, host.publicKey, '1-a:lisbon-2');
    expect(sealed.alg).toBe(SEAL_ALG);
    expect(JSON.stringify(sealed)).not.toContain(PRIVATE);
    expect(host.open(sealed, '1-a:lisbon-2')).toBe(CONFIG);
    expect(() => host.open(sealed, '1-b:lisbon-2')).toThrow();
    expect(() => hostKey().open(sealed, '1-a:lisbon-2')).toThrow();
  });

  it('adds an exit: the folder only ever has the sealed config, and the host\'s answer comes back', async () => {
    const host = hostKey();
    const { exits, audits, seen, dir } = setup(report({ sealKey: host.publicKey }), (request) => {
      expect(host.open(request.sealed as never, `${String(request.id)}:${String(request.name)}`)).toBe(CONFIG);
      return { ok: true, message: 'lisbon-2 added' };
    });
    const result = await exits.add({ name: 'lisbon-2', config: CONFIG });
    expect(result).toMatchObject({ ok: true, message: 'lisbon-2 added' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ format: 1, op: 'add', name: 'lisbon-2' });
    expect(String(seen[0]!.id)).toMatch(/^[0-9]{13}-[A-Za-z0-9_-]{12}$/);
    expect(JSON.stringify(seen)).not.toContain(PRIVATE);
    expect(JSON.stringify(audits)).not.toContain(PRIVATE);
    expect(audits).toEqual([expect.objectContaining({ action: 'operator_console.primary_device.exit_added', metadataJson: { name: 'lisbon-2', hostKey: false, ok: true } })]);
    expect(statSync(join(dir, EXIT_REQUESTS_DIR)).mode & 0o777).toBe(0o700);
  });

  it('says so when the host refuses, or has not answered yet', async () => {
    const refused = setup(report(), () => ({ ok: false, message: 'spare is assigned to com.whatsapp@11' }));
    expect(await refused.exits.remove('spare')).toMatchObject({ ok: false, message: 'spare is assigned to com.whatsapp@11' });
    const quiet = setup(report(), null);
    expect(await quiet.exits.key({ name: 'lisbon-3' })).toMatchObject({ ok: false, message: null });
    // The request stays for the host's next pass.
    expect(readdirSync(join(quiet.dir, EXIT_REQUESTS_DIR)).filter((name) => name.endsWith('.json'))).toHaveLength(1);
  });

  it('asks nothing of a host that does not report exits, or cannot open sealed configs', async () => {
    await expect(setup(null).exits.remove('spare')).rejects.toMatchObject({ statusCode: 503 });
    const old = report();
    delete (old as Partial<IdentityStatus>).exitList;
    await expect(setup(old).exits.key({ name: 'x' })).rejects.toMatchObject({ statusCode: 503 });
    const { exits, dir } = setup(report({ sealKey: null }));
    await expect(exits.add({ name: 'lisbon-2', config: CONFIG })).rejects.toMatchObject({ statusCode: 503 });
    expect(() => readdirSync(join(dir, EXIT_REQUESTS_DIR))).toThrow();
  });

  it('checks names and settings before asking', async () => {
    const { exits, seen } = setup(report(), () => ({ ok: true, message: 'ok' }));
    await expect(exits.remove('../etc')).rejects.toMatchObject({ statusCode: 400 });
    await expect(exits.add({ name: 'a b', config: CONFIG })).rejects.toMatchObject({ statusCode: 400 });
    await expect(exits.settings({ whenFull: 'share', assign: { 'com.whatsapp@0': 'spare' } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(exits.settings({ whenFull: 'share', assign: {}, system: 'block' })).rejects.toMatchObject({ statusCode: 400 });
    expect(seen).toEqual([]);
    expect(await exits.settings({ whenFull: 'share', assign: { 'com.whatsapp@10': 'spare' } })).toMatchObject({ ok: true });
    expect(seen[0]).toMatchObject({ op: 'settings', settings: { when_full: 'share', assign: { 'com.whatsapp@10': 'spare' } } });
  });

  it('shows the exits as the host reports them', () => {
    const view = exitsView(report({ keys: { 'lisbon-3': 'P'.repeat(43) + '=' }, requests: { '1-a': { ok: false, message: 'no', at: '2026-12-08T17:00:00Z' } } }));
    expect(view).toMatchObject({
      reported: true, canSeal: false, whenFull: 'refuse', system: 'host', direct: ['com.whatsapp@0'],
      apps: ['com.whatsapp@10'], keys: [{ name: 'lisbon-3', publicKey: 'P'.repeat(43) + '=' }],
      recent: [{ id: '1-a', ok: false, message: 'no' }]
    });
    expect(view.exits[0]).toMatchObject({ name: 'lisbon-1', handshakeAt: '2026-12-08T17:58:00.000Z', identities: ['com.whatsapp@10'] });
    expect(exitsView(null)).toMatchObject({ reported: false, exits: [], apps: [] });
    // An app assigned an exit stays in the list even before it has an identity, so a save keeps it.
    const assigned = report();
    assigned.settings!.assign = { 'com.whatsapp@11': 'spare' };
    expect(exitsView(assigned).apps).toEqual(['com.whatsapp@10', 'com.whatsapp@11']);
  });
});
