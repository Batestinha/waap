import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { carrierRuleBodySchema, type CarrierRuleBody } from '../packages/telephony-protocol/src';
import { createTelephonyServer, listen } from './fixtures/telephony/service/src/server';
import { DEFAULT_CONFIG, TelephonyService } from './fixtures/telephony/service/src/service';
import { StateStore } from './fixtures/telephony/service/src/store';
import { deliverPdu, FakeCard, FakeModem } from './fixtures/telephony/service/test/fakes';
import { TelephonyClient, TelephonyRequestError, TelephonyUnavailableError } from '../src/platform/telephony/client';
import { TelephonyManagementService } from '../src/platform/operatorConsole/telephonyManagement';
import { classifyNotificationAudit } from '../src/platform/operatorConsole/notificationPolicy';
import { notificationSourceFromAudit } from '../src/platform/operatorConsole/notificationCenterService';

const A = '8935101000000000011';
const B = '8935101000000000022';
const NUMBER_B = '351930000002';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function rule(patch: Partial<CarrierRuleBody> = {}): CarrierRuleBody {
  return carrierRuleBodySchema.parse({
    name: 'Test carrier', status: 'unconfirmed', source: 'test', inactivityDays: 60, marginDays: 20, visitEveryDays: 7,
    qualifyingEvents: ['call'], call: { minConnectedSeconds: 1, answerTimeoutSeconds: 10, target: { kind: 'configured-default' } },
    sms: null, ussd: { balanceCode: null, balanceRegex: null, validityRegex: null, ownNumberCode: null }, data: null,
    chargeSms: { senders: [], regex: null }, proof: 'event-completed', lowBalance: null, topUp: null, ...patch
  });
}

/**
 * The real telephony service (Batestinha/telephony, copied into tests/fixtures/telephony) on a Unix socket, with the
 * scripted modem and card of its own tests.
 */
async function sidecar(): Promise<{ socket: string; modem: FakeModem; dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wabp-telephony-console-'));
  const card = new FakeCard();
  card.add(A, true, 'UZO');
  card.add(B, false, 'Lyca');
  const modem = new FakeModem(card);
  const service = new TelephonyService(new StateStore(path.join(dir, 'state.json'), path.join(dir, 'journal.log')), card, async () => modem, {
    ...DEFAULT_CONFIG, revision: 'test', retentionTarget: '351919999999', tickMs: 1e9, statusEveryMs: 1e9, homeDelayMs: 1e9,
    simTimeoutMs: 200, attachTimeoutMs: 500, reconnectMs: 1e9, pollMs: 10, secondMs: 5
  });
  const server = createTelephonyServer(service);
  const socket = path.join(dir, 'telephony.sock');
  await listen(server, socket);
  await service.start({ seed: rule() });
  cleanups.push(() => {
    service.stop();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { socket, modem, dir };
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i += 1) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

function management(client: TelephonyClient, settings = new Map<string, unknown>()) {
  const audits: Array<{ action: string; targetJson?: unknown; metadataJson?: unknown }> = [];
  const service = new TelephonyManagementService({
    telephony: client,
    db: {
      whatsAppAccount: { findMany: async () => [{ id: 'account-b', phoneNumber: `+${NUMBER_B}`, displayName: 'Bot B' }] },
      botSetting: {
        findUnique: async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { valueJson: settings.get(where.key) } : null),
        upsert: async ({ where, create }: { where: { key: string }; create: { valueJson: unknown } }) => {
          settings.set(where.key, create.valueJson);
          return {};
        }
      }
    } as never,
    audit: { record: async (record) => { audits.push(record); } },
    log: () => undefined
  });
  return { service, audits, settings };
}

describe('TelephonyClient', () => {
  it('is off unless the install names a socket', () => {
    expect(TelephonyClient.fromEnv({})).toBeNull();
    expect(TelephonyClient.fromEnv({ WABP_TELEPHONY_SOCKET: '/run/wabp-telephony/telephony.sock' })).toBeInstanceOf(TelephonyClient);
  });

  it('says the sidecar does not answer when its socket is missing', async () => {
    await expect(new TelephonyClient('/nonexistent/telephony.sock').hello()).rejects.toBeInstanceOf(TelephonyUnavailableError);
  });

  it('takes a registration lease on the real sidecar and collects WhatsApp\'s code once', async () => {
    const { socket, modem } = await sidecar();
    const client = new TelephonyClient(socket);
    const hello = await client.hello();
    expect(hello.modem.present).toBe(true);
    const profile = (await client.profiles()).find((p) => p.iccidTail === B.slice(-4))!;
    await client.patchProfile(profile.id, { number: NUMBER_B, updatedBy: 'test' });
    await expect(client.requestLease('351910101010', 'registration')).rejects.toMatchObject({ status: 404, code: 'not-on-card' });
    const lease = await client.requestLease(NUMBER_B, 'registration', 35 * 60_000);
    await until(() => client.lease(lease.id), (l) => l.state === 'ready');
    modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 123-456' }));
    await until(() => client.lease(lease.id), (l) => l.codeWaiting);
    expect((await client.leaseCode(lease.id)).code).toBe('123456');
    expect((await client.leaseCode(lease.id))).toMatchObject({ code: null, collected: true });
    expect((await client.releaseLease(lease.id)).state).toBe('released');
  });
});

describe('TelephonyManagementService', () => {
  it('shows profiles with the console\'s account for their number', async () => {
    const { socket } = await sidecar();
    const { service, audits } = management(new TelephonyClient(socket));
    const before = await service.status();
    const b = before.profiles!.find((p) => p.iccidTail === B.slice(-4))!;
    const patched = await service.patchProfile(b.id, { phoneNumber: '+351 930 000 002', carrier: 'seed' });
    expect(patched).toMatchObject({ number: NUMBER_B, phoneNumber: `+${NUMBER_B}`, account: { whatsAppAccountId: 'account-b', displayName: 'Bot B' } });
    expect(audits).toEqual([{ action: 'operator_console.telephony.profile_updated', targetJson: { profileId: b.id }, metadataJson: { fields: ['phoneNumber', 'carrier'] } }]);
    const status = await service.status();
    expect(status).toMatchObject({ available: true, reachable: true });
    expect(status.carriers?.map((c) => c.id)).toEqual(['seed']);
    await expect(service.patchProfile(b.id, { phoneNumber: 'abc' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('saves carrier rules with their change audited, and names an invalid field', async () => {
    const { socket } = await sidecar();
    const { service, audits } = management(new TelephonyClient(socket));
    await expect(service.putCarrier('seed', { rule: { ...rule(), marginDays: 90 } })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('marginDays') });
    const saved = await service.putCarrier('seed', { rule: rule({ inactivityDays: 90, status: 'confirmed' }) });
    expect(saved).toMatchObject({ origin: 'edited', version: 2 });
    expect(audits[0]).toMatchObject({
      action: 'operator_console.telephony.carrier_rule_saved',
      metadataJson: { version: 2, before: expect.objectContaining({ inactivityDays: 60 }), after: expect.objectContaining({ inactivityDays: 90 }) }
    });
  });

  it('never audits or returns an activation code', async () => {
    const { socket } = await sidecar();
    const { service, audits } = management(new TelephonyClient(socket));
    const download = await service.download({ activationCode: 'LPA:1$smdp.example.com$SECRET-ID', phoneNumber: '+351 960 000 003', carrier: 'seed' });
    await until(() => service.downloadState(download.id), (d) => d.state === 'done');
    expect(JSON.stringify(audits)).not.toContain('SECRET');
    expect(JSON.stringify(download)).not.toContain('SECRET');
    await expect(service.download({ activationCode: 'not a code' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('turns warnings into audit rows once, also after the sidecar\'s state was replaced', async () => {
    const first = await sidecar();
    const client = new TelephonyClient(first.socket);
    const { service, audits, settings } = management(client);
    first.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 999-111' }));
    await until(() => client.events(0), (events) => events.some((e) => e.kind === 'unsolicited-code'));
    expect(await service.collectEvents()).toBe(1);
    expect(audits[0]).toMatchObject({ action: 'telephony.event.unsolicited-code', metadataJson: { severity: 'critical' } });
    expect(JSON.stringify(audits)).not.toContain('999');
    expect(await service.collectEvents()).toBe(0);

    // A new sidecar state: its events count from 1 again.
    const second = await sidecar();
    const { service: again, audits: newAudits } = management(new TelephonyClient(second.socket), settings);
    second.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 222-333' }));
    await until(() => new TelephonyClient(second.socket).events(0), (events) => events.some((e) => e.kind === 'unsolicited-code'));
    expect(await again.collectEvents()).toBe(1);
    expect(newAudits.map((a) => a.action)).toEqual(['telephony.event.unsolicited-code']);
  });

  it('says so when the sidecar does not answer', async () => {
    const { service } = management(new TelephonyClient('/nonexistent/telephony.sock'));
    expect(await service.status()).toMatchObject({ available: true, reachable: false, problem: expect.stringContaining('does not answer') });
    await expect(service.runRetention('p0123456789ab', {})).rejects.toMatchObject({ statusCode: 503 });
  });

  it('maps sidecar refusals to console errors', () => {
    expect(new TelephonyRequestError(409, 'carrier-in-use', 'A profile still uses this carrier rule.').status).toBe(409);
  });
});

describe('telephony notifications', () => {
  it('raise telephony warnings in their own category, with the sidecar\'s text and page', () => {
    const event = {
      id: 'audit-1', action: 'telephony.event.unsolicited-code', createdAt: new Date('2026-12-07T02:00:00Z'),
      targetJson: { profileId: 'p0123456789ab', label: 'Bot B' },
      metadataJson: { severity: 'critical', message: 'A WhatsApp verification code reached Bot B while no registration was running here.' }
    } as never;
    expect(classifyNotificationAudit(event)).toMatchObject({ category: 'telephony-problems', severity: 'critical', problem: false, targetLabel: 'Bot B' });
    expect(notificationSourceFromAudit(event)).toMatchObject({
      category: 'telephony-problems', severity: 'critical', title: 'WhatsApp code nobody here asked for',
      detail: 'A WhatsApp verification code reached Bot B while no registration was running here.',
      actions: [{ kind: 'navigate', path: '/operations/telephony' }]
    });
  });
});
