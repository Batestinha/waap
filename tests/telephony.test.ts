import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { carrierRuleBodySchema, type CarrierRuleBody } from '../packages/telephony-protocol/src';
import { parseConsumers, type Consumer } from './fixtures/telephony/service/src/consumers';
import { createTelephonyServer, listen } from './fixtures/telephony/service/src/server';
import { DEFAULT_CONFIG, TelephonyService } from './fixtures/telephony/service/src/service';
import { StateStore } from './fixtures/telephony/service/src/store';
import { deliverPdu, FakeCard, FakeModem } from './fixtures/telephony/service/test/fakes';
import { TelephonyClient, TelephonyRequestError, TelephonyUnavailableError, WHATSAPP_CODE } from '../src/platform/telephony/client';
import { TelephonyManagementService } from '../src/platform/operatorConsole/telephonyManagement';
import { classifyNotificationAudit } from '../src/platform/operatorConsole/notificationPolicy';
import { notificationSourceFromAudit } from '../src/platform/operatorConsole/notificationCenterService';

const A = '8935101000000000011';
const B = '8935101000000000022';
const NUMBER_A = '351930000001';
const NUMBER_B = '351930000002';
const FIXTURE = path.join(__dirname, 'fixtures/telephony');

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

/** As Columbarium's install names them: its admin, and the console as the owner of the bots' numbers, watching for WhatsApp's codes. */
const CONSUMERS = parseConsumers({
  consumers: {
    me: { role: 'admin' },
    wabp: { role: 'consumer', watch: [WHATSAPP_CODE], maxLeases: 4 }
  }
});

/**
 * Columbarium, the telephony platform (Batestinha/columbarium, copied into tests/fixtures/telephony), with the scripted
 * modem and card of its own tests and a socket per consumer. Its admin numbers both profiles and gives B to `wabp`;
 * the console speaks only on wabp's socket. `active` is the profile the card starts with enabled.
 */
async function columbarium(active: 'A' | 'B' = 'A'): Promise<{ socket: string; modem: FakeModem; service: TelephonyService; wabp: Consumer; a: string; b: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wabp-columbarium-console-'));
  const card = new FakeCard();
  card.add(A, active === 'A', 'UZO');
  card.add(B, active === 'B', 'Lyca');
  const modem = new FakeModem(card);
  const service = new TelephonyService(new StateStore(path.join(dir, 'state.json'), path.join(dir, 'journal.log')), card, async () => modem, {
    ...DEFAULT_CONFIG, revision: 'test', retentionTarget: '351919999999', tickMs: 1e9, statusEveryMs: 1e9, homeDelayMs: 1e9,
    simTimeoutMs: 200, attachTimeoutMs: 500, reconnectMs: 1e9, pollMs: 10, secondMs: 5, consumers: CONSUMERS
  });
  const sockets: Record<string, string> = {};
  for (const consumer of CONSUMERS) {
    mkdirSync(path.join(dir, consumer.name));
    sockets[consumer.name] = path.join(dir, consumer.name, 'telephony.sock');
    const server = createTelephonyServer(service, consumer);
    await listen(server, sockets[consumer.name]!);
    cleanups.push(() => server.close());
  }
  await service.start({ seed: rule() });
  cleanups.push(() => {
    service.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  // Columbarium's admin (`columbarium set` on the host) numbers the profiles and gives B to the console.
  const profiles = service.profiles(CONSUMERS.find((c) => c.name === 'me')!);
  const a = profiles.find((p) => p.iccidTail === A.slice(-4))!.id;
  const b = profiles.find((p) => p.iccidTail === B.slice(-4))!.id;
  service.patchProfile(a, { number: NUMBER_A, updatedBy: 'test' });
  service.patchProfile(b, { number: NUMBER_B, carrier: 'seed', owner: 'wabp', updatedBy: 'test' });
  return { socket: sockets.wabp!, modem, service, wabp: CONSUMERS.find((c) => c.name === 'wabp')!, a, b };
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

  it('says Columbarium does not answer when its socket is missing', async () => {
    await expect(new TelephonyClient('/nonexistent/telephony.sock').hello()).rejects.toBeInstanceOf(TelephonyUnavailableError);
  });

  it('asks for the same WhatsApp code that Columbarium watches the console\'s numbers for', () => {
    const file = JSON.parse(readFileSync(path.join(FIXTURE, 'deploy/topomare/consumers.json'), 'utf8'));
    expect(parseConsumers(file).find((c) => c.name === 'wabp')!.watch).toEqual([WHATSAPP_CODE]);
  });

  it('sees only its own numbers, and takes a registration lease that collects WhatsApp\'s code once', async () => {
    const { socket, modem } = await columbarium();
    const client = new TelephonyClient(socket);
    const hello = await client.hello();
    expect(hello).toMatchObject({ protocols: [2], consumer: { name: 'wabp', role: 'consumer' }, card: { profiles: 1, freeBytes: null } });
    expect((await client.profiles()).map((p) => p.number)).toEqual([NUMBER_B]);
    // A number Columbarium did not give the console is as unknown as one not on the card: onboarding asks a person.
    await expect(client.requestLease({ number: NUMBER_A, purpose: 'WhatsApp registration', expect: WHATSAPP_CODE }))
      .rejects.toMatchObject({ status: 404, code: 'not-on-card' });
    const lease = await client.requestLease({ number: NUMBER_B, purpose: 'WhatsApp registration', expect: WHATSAPP_CODE, ttlMs: 35 * 60_000 });
    expect(lease.expectsCode).toBe(true);
    await until(() => client.lease(lease.id), (l) => l.state === 'ready');
    // A carrier's SMS with digits is not WhatsApp's code.
    modem.deliver(deliverPdu({ sender: 'Lyca', alphanumeric: true, text: 'Carregamento de 10,00 EUR. Ref 482913' }));
    modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'O seu código do WhatsApp: 123-456', ucs2: true }));
    await until(() => client.lease(lease.id), (l) => l.codeWaiting);
    expect((await client.leaseCode(lease.id)).code).toBe('123456');
    expect((await client.leaseCode(lease.id))).toMatchObject({ code: null, collected: true });
    expect((await client.releaseLease(lease.id)).state).toBe('released');
    const sms = await client.messages();
    expect(sms.find((m) => m.sender === 'WhatsApp')).toMatchObject({ kind: 'code' });
    expect(JSON.stringify(sms)).not.toContain('123-456');
  });
});

describe('TelephonyManagementService', () => {
  it('shows the console\'s numbers with its account for each, and changes only an owner\'s fields', async () => {
    const { socket, b } = await columbarium();
    const { service, audits } = management(new TelephonyClient(socket));
    const before = await service.status();
    expect(before).toMatchObject({ available: true, reachable: true });
    expect(before.profiles!.map((p) => p.id)).toEqual([b]);
    expect(before.profiles![0]).toMatchObject({ number: NUMBER_B, phoneNumber: `+${NUMBER_B}`, owner: 'wabp', account: { whatsAppAccountId: 'account-b', displayName: 'Bot B' } });
    expect(before.carriers?.map((c) => c.id)).toEqual(['seed']);
    const patched = await service.patchProfile(b, { label: 'Bot B\'s number', note: 'Bought 2026-12', collectEveryHours: 12 });
    expect(patched).toMatchObject({ label: 'Bot B\'s number', note: 'Bought 2026-12', collectEveryHours: 12, account: { displayName: 'Bot B' } });
    expect(audits).toEqual([{ action: 'operator_console.telephony.profile_updated', targetJson: { profileId: b }, metadataJson: { fields: ['label', 'note', 'collectEveryHours'] } }]);
    expect(await service.patchProfile(b, { label: null })).toMatchObject({ label: null, note: 'Bought 2026-12' });
    // The number, its carrier rule and the rest are Columbarium's admin's.
    await expect(service.patchProfile(b, { phoneNumber: '+351 930 000 009' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.patchProfile(b, { carrier: 'seed' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('reports a number in a phone as used there, and only then', async () => {
    const { socket, service: columbariumService, wabp, b } = await columbarium();
    const { service, audits } = management(new TelephonyClient(socket));
    await expect(service.reportActivity(b)).rejects.toMatchObject({ statusCode: 409 });
    await columbariumService.changeLifecycle(wabp, b, { action: 'take-out', updatedBy: 'test' });
    await columbariumService.changeLifecycle(wabp, b, { action: 'taken-out', iccidTail: B.slice(-4), updatedBy: 'test' });
    const reported = await service.reportActivity(b);
    expect(reported).toMatchObject({ lifecycle: 'out', onCard: false, lastQualifyingEvent: 'reported' });
    expect(audits.map((a) => a.action)).toEqual(['operator_console.telephony.activity_reported']);
  });

  it('turns warnings about its numbers into audit rows once, also after Columbarium\'s state was replaced', async () => {
    const first = await columbarium('B');
    const client = new TelephonyClient(first.socket);
    const { service, audits, settings } = management(client);
    first.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 999-111' }));
    await until(() => client.events(0), (events) => events.some((e) => e.kind === 'unsolicited-code'));
    expect(await service.collectEvents()).toBe(1);
    expect(audits[0]).toMatchObject({
      action: 'telephony.event.unsolicited-code', targetJson: { profileId: first.b, label: 'Bot B' },
      metadataJson: { severity: 'critical', message: expect.stringContaining('A code for WhatsApp reached') }
    });
    expect(JSON.stringify(audits)).not.toContain('999');
    expect(await service.collectEvents()).toBe(0);

    // A new Columbarium state: its events count from 1 again.
    const second = await columbarium('B');
    const { service: again, audits: newAudits } = management(new TelephonyClient(second.socket), settings);
    second.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 222-333' }));
    await until(() => new TelephonyClient(second.socket).events(0), (events) => events.some((e) => e.kind === 'unsolicited-code'));
    expect(await again.collectEvents()).toBe(1);
    expect(newAudits.map((a) => a.action)).toEqual(['telephony.event.unsolicited-code']);
  });

  it('never hears of a code that reached a number Columbarium did not give it', async () => {
    const { socket, modem } = await columbarium('A');
    const client = new TelephonyClient(socket);
    const { service } = management(client);
    modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 999-111' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await client.messages()).toEqual([]);
    expect(await service.collectEvents()).toBe(0);
  });

  it('says so when Columbarium does not answer', async () => {
    const { service } = management(new TelephonyClient('/nonexistent/telephony.sock'));
    expect(await service.status()).toMatchObject({ available: true, reachable: false, problem: expect.stringContaining('Columbarium does not answer') });
    await expect(service.patchProfile('p0123456789ab', { label: 'x' })).rejects.toMatchObject({ statusCode: 503 });
  });

  it('maps Columbarium\'s refusals to console errors', () => {
    expect(new TelephonyRequestError(409, 'lifecycle', 'The number is active.').status).toBe(409);
  });
});

describe('telephony notifications', () => {
  it('raise Columbarium\'s warnings in their own category, with its text and page', () => {
    const event = {
      id: 'audit-1', action: 'telephony.event.unsolicited-code', createdAt: new Date('2026-12-07T02:00:00Z'),
      targetJson: { profileId: 'p0123456789ab', label: 'Bot B' },
      metadataJson: { severity: 'critical', message: 'A code for WhatsApp reached Bot B while no lease waited for it: someone may be using this number elsewhere.' }
    } as never;
    expect(classifyNotificationAudit(event)).toMatchObject({ category: 'telephony-problems', severity: 'critical', problem: false, targetLabel: 'Bot B' });
    expect(notificationSourceFromAudit(event)).toMatchObject({
      category: 'telephony-problems', severity: 'critical', title: 'A code nobody here asked for',
      detail: 'A code for WhatsApp reached Bot B while no lease waited for it: someone may be using this number elsewhere.',
      actions: [{ kind: 'navigate', path: '/operations/telephony' }]
    });
  });

  it('name every warning Columbarium raises', () => {
    for (const kind of ['retention-failed', 'retention-unproven', 'balance-low', 'top-up-due', 'expiry-near', 'modem-missing', 'card-missing', 'profile-missing', 'retention-reminder']) {
      const title = classifyNotificationAudit({ id: kind, action: `telephony.event.${kind}`, createdAt: new Date(), targetJson: {}, metadataJson: { severity: 'warning' } } as never)?.title;
      expect(title, kind).not.toBe('Telephony needs attention');
    }
  });
});
