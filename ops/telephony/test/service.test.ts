import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { carrierRuleBodySchema, type CarrierRuleBody, type Lease } from '../../../packages/telephony-protocol/src';
import { createTelephonyServer, listen } from '../../../packages/telephony/src/server';
import { DEFAULT_CONFIG, TelephonyService } from '../../../packages/telephony/src/service';
import { StateStore } from '../../../packages/telephony/src/store';
import { deliverPdu, FakeCard, FakeModem } from '../../../packages/telephony/test/fakes';

const A = '8935101000000000011';
const B = '8935101000000000022';
const NUMBER_A = '351920000001';
const NUMBER_B = '351930000002';
const TARGET = '351919999999';

function seedRule(patch: Partial<CarrierRuleBody> = {}): CarrierRuleBody {
  return carrierRuleBodySchema.parse({
    name: 'Seed carrier',
    status: 'unconfirmed',
    source: 'test',
    inactivityDays: 60,
    marginDays: 20,
    visitEveryDays: 7,
    qualifyingEvents: ['call'],
    call: { minConnectedSeconds: 1, answerTimeoutSeconds: 10, target: { kind: 'configured-default' } },
    sms: null,
    ussd: { balanceCode: null, balanceRegex: null, validityRegex: null, ownNumberCode: null },
    data: null,
    chargeSms: { senders: [], regex: null },
    proof: 'event-completed',
    lowBalance: null,
    topUp: null,
    ...patch
  });
}

interface Harness {
  card: FakeCard;
  modem: FakeModem;
  service: TelephonyService;
  call: <T = any>(method: string, path: string, body?: unknown) => Promise<{ status: number; body: T }>;
  stateDir: string;
}

const cleanups: Array<() => void> = [];
after(() => cleanups.forEach((c) => c()));

async function harness(setup: (card: FakeCard, modem: FakeModem) => void = () => undefined): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'wabp-telephony-svc-'));
  const card = new FakeCard();
  card.add(A, true, 'UZO');
  card.add(B, false, 'Lyca');
  const modem = new FakeModem(card);
  setup(card, modem);
  const store = new StateStore(join(dir, 'state.json'), join(dir, 'journal.log'));
  const service = new TelephonyService(store, card, async () => modem, {
    ...DEFAULT_CONFIG,
    revision: 'test',
    retentionTarget: TARGET,
    tickMs: 1e9,
    statusEveryMs: 1e9,
    homeDelayMs: 1e9,
    simTimeoutMs: 200,
    attachTimeoutMs: 500,
    reconnectMs: 1e9,
    pollMs: 10,
    secondMs: 5
  });
  const server = createTelephonyServer(service);
  const socket = join(dir, 'telephony.sock');
  await listen(server, socket);
  await service.start({ seed: seedRule() });
  cleanups.push(() => {
    service.stop();
    server.close();
  });
  const call = <T,>(method: string, path: string, body?: unknown) => new Promise<{ status: number; body: T }>((resolve, reject) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const req = request({ socketPath: socket, method, path, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') as T }));
    });
    req.on('error', reject);
    req.end(text);
  });
  return { card, modem, service, call, stateDir: dir };
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function mapNumbers(h: Harness): Promise<{ a: string; b: string }> {
  const { body } = await h.call<{ profiles: Array<{ id: string; iccidTail: string }> }>('GET', '/profiles');
  const a = body.profiles.find((p) => p.iccidTail === A.slice(-4))!.id;
  const b = body.profiles.find((p) => p.iccidTail === B.slice(-4))!.id;
  assert.equal((await h.call('PATCH', `/profiles/${a}`, { number: NUMBER_A, home: true, updatedBy: 'test' })).status, 200);
  assert.equal((await h.call('PATCH', `/profiles/${b}`, { number: NUMBER_B, updatedBy: 'test' })).status, 200);
  return { a, b };
}

test('hello reports the modem, the card and the active profile', async () => {
  const h = await harness();
  const { body } = await h.call<any>('GET', '/hello');
  assert.equal(body.modem.present, true);
  assert.equal(body.modem.model, 'EG25');
  assert.equal(body.modem.simReady, true);
  assert.equal(body.modem.network.registered, true);
  assert.equal(body.card.profiles, 2);
  assert.match(body.activeProfileId, /^p[0-9a-f]{12}$/);
  const profiles = (await h.call<any>('GET', '/profiles')).body.profiles;
  // The API never shows a whole ICCID.
  assert.doesNotMatch(JSON.stringify(profiles), new RegExp(A));
});

test('a registration lease switches to the number, and its WhatsApp code is handed out once', async () => {
  const h = await harness();
  const { b } = await mapNumbers(h);
  const started = await h.call<Lease>('POST', '/leases', { number: NUMBER_B, purpose: 'registration' });
  assert.equal(started.status, 202);
  const ready = await until(() => h.call<Lease>('GET', `/leases/${started.body.id}`), (r) => r.body.state === 'ready');
  assert.equal(ready.body.profileId, b);
  assert.equal(h.modem.activeIccid, B);
  assert.equal((await h.call<any>('GET', '/hello')).body.activeProfileId, b);

  h.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: '<#> Your WhatsApp code: 123-456 Don\'t share this code' }));
  await until(() => h.call<Lease>('GET', `/leases/${started.body.id}`), (r) => r.body.codeWaiting);
  const code = await h.call<any>('GET', `/leases/${started.body.id}/code`);
  assert.deepEqual([code.body.code, code.body.collected], ['123456', false]);
  const again = await h.call<any>('GET', `/leases/${started.body.id}/code`);
  assert.deepEqual([again.body.code, again.body.collected], [null, true]);

  const messages = (await h.call<any>('GET', '/messages')).body.messages;
  assert.equal(messages[0].kind, 'whatsapp-code');
  assert.doesNotMatch(messages[0].body, /123/);
  assert.equal(h.modem.sms.size, 0, 'the SMS left the modem store');
  // The code was never written to disk.
  assert.doesNotMatch(readFileSync(join(h.stateDir, 'state.json'), 'utf8'), /123-?456/);
  assert.doesNotMatch(readFileSync(join(h.stateDir, 'journal.log'), 'utf8'), /123-?456|351930000002/);

  // WhatsApp sends a new code (a resend): it is handed out too.
  h.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 222-333' }));
  await until(() => h.call<Lease>('GET', `/leases/${started.body.id}`), (r) => r.body.codeWaiting);
  assert.equal((await h.call<any>('GET', `/leases/${started.body.id}/code`)).body.code, '222333');

  const released = await h.call<Lease>('DELETE', `/leases/${started.body.id}`);
  assert.equal(released.body.state, 'released');
  // A code sent just after the registration ended is late, not someone else's.
  h.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'Your WhatsApp code: 444-555' }));
  await until(async () => readFileSync(join(h.stateDir, 'journal.log'), 'utf8'), (j) => j.includes('arrived-after-its-registration'));
  const events = (await h.call<any>('GET', '/events?since=0')).body.events;
  assert.ok(!events.some((e: any) => e.kind === 'unsolicited-code'));
});

test('a WhatsApp code with no registration running raises a critical event', async () => {
  const h = await harness();
  await mapNumbers(h);
  h.modem.deliver(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'O seu código do WhatsApp: 999-111', ucs2: true }));
  const events = await until(() => h.call<any>('GET', '/events?since=0'), (r) => r.body.events.some((e: any) => e.kind === 'unsolicited-code'));
  const event = events.body.events.find((e: any) => e.kind === 'unsolicited-code');
  assert.equal(event.severity, 'critical');
  assert.doesNotMatch(event.message, /999/);
});

test('a switch the modem does not refresh by itself gets a radio off/on', async () => {
  const h = await harness((_card, modem) => {
    modem.needsRadioCycle = true;
    modem.iccidSuffix = '7';
  });
  await mapNumbers(h);
  const started = await h.call<Lease>('POST', '/leases', { number: NUMBER_B, purpose: 'check' });
  await until(() => h.call<Lease>('GET', `/leases/${started.body.id}`), (r) => r.body.state === 'ready');
  assert.ok(h.modem.commands.includes('AT+CFUN=0'));
  assert.ok(h.modem.commands.includes('AT+CFUN=1'));
  assert.ok(!h.modem.commands.some((c) => c.startsWith('AT+CFUN=1,1')), 'never a module reset');
});

test('a lease for a number no profile carries is refused', async () => {
  const h = await harness();
  const refused = await h.call<any>('POST', '/leases', { number: '351910101010', purpose: 'registration' });
  assert.equal(refused.status, 404);
  assert.doesNotMatch(JSON.stringify(refused.body), /351910101010/);
});

test('carrier rules are edited over the API; invalid ones name the field; one in use cannot go', async () => {
  const h = await harness();
  const { a } = await mapNumbers(h);
  const list = await h.call<any>('GET', '/carriers');
  assert.equal(list.body.carriers[0].origin, 'seed');
  const bad = await h.call<any>('PUT', '/carriers/seed', { rule: { ...seedRule(), marginDays: 90 }, updatedBy: 'operator' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /marginDays/);
  const ok = await h.call<any>('PUT', '/carriers/seed', { rule: seedRule({ inactivityDays: 90, status: 'confirmed' }), updatedBy: 'operator' });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.origin, ok.body.version, ok.body.rule.inactivityDays], ['edited', 2, 90]);
  const added = await h.call<any>('PUT', '/carriers/new-mvno', { rule: seedRule({ name: 'New MVNO' }), updatedBy: 'operator' });
  assert.equal(added.status, 200);
  assert.equal((await h.call('PATCH', `/profiles/${a}`, { carrier: 'seed', updatedBy: 'operator' })).status, 200);
  assert.equal((await h.call('DELETE', '/carriers/seed')).status, 409);
  assert.equal((await h.call('DELETE', '/carriers/new-mvno')).status, 200);
  const override = await h.call<any>('PATCH', `/profiles/${a}`, { overrides: { marginDays: 95 }, updatedBy: 'operator' });
  assert.equal(override.status, 400);
  const good = await h.call<any>('PATCH', `/profiles/${a}`, { overrides: { inactivityDays: 30, marginDays: 5 }, updatedBy: 'operator' });
  assert.equal(good.body.retention.ruleOrigin, 'override');
});

test('a forced retention visit calls the configured target and records the call', async () => {
  const h = await harness();
  const { b } = await mapNumbers(h);
  await h.call('PATCH', `/profiles/${b}`, { carrier: 'seed', updatedBy: 'operator' });
  const run = await h.call<any>('POST', `/retention/${b}/run`, { force: true });
  assert.equal(run.status, 202);
  const profile = await until(() => h.call<any>('GET', '/profiles'), (r) => r.body.profiles.find((p: any) => p.id === b).lastQualifyingEvent === 'call');
  const visited = profile.body.profiles.find((p: any) => p.id === b);
  assert.equal(visited.retention.state, 'ok');
  assert.deepEqual(h.modem.dialed, [TARGET]);
  assert.equal(h.modem.call, null, 'hung up');
  const calls = (await h.call<any>('GET', '/calls')).body.calls;
  assert.equal(calls[0].result, 'connected');
});

test('a registration lease interrupts a retention visit', async () => {
  const h = await harness((_card, modem) => {
    modem.answerAfterMs = null;
  });
  const { a } = await mapNumbers(h);
  await h.call('PATCH', `/profiles/${a}`, { carrier: 'seed', updatedBy: 'operator' });
  await h.call('POST', `/retention/${a}/run`, { force: true });
  await until(async () => h.modem.dialed.length, (n) => n > 0);
  const lease = await h.call<Lease>('POST', '/leases', { number: NUMBER_B, purpose: 'registration' });
  await until(() => h.call<Lease>('GET', `/leases/${lease.body.id}`), (r) => r.body.state === 'ready');
  assert.equal(h.modem.call, null, 'the retention call was hung up');
  assert.match(readFileSync(join(h.stateDir, 'journal.log'), 'utf8'), /retention yields to registration/);
});

test('a download adds a profile with its number and carrier, and never echoes the activation code', async () => {
  const h = await harness();
  const code = 'LPA:1$smdp.example.com$SECRET-MATCHING-ID';
  const started = await h.call<any>('POST', '/profiles/downloads', { activationCode: code, number: '351960000003', carrier: 'seed', nickname: 'Test bot 2', updatedBy: 'operator' });
  assert.equal(started.status, 202);
  const done = await until(() => h.call<any>('GET', `/profiles/downloads/${started.body.id}`), (r) => r.body.state === 'done' || r.body.state === 'failed');
  assert.equal(done.body.state, 'done');
  const profile = (await h.call<any>('GET', '/profiles')).body.profiles.find((p: any) => p.id === done.body.profileId);
  assert.deepEqual([profile.number, profile.carrier, profile.nickname], ['351960000003', 'seed', 'Test bot 2']);
  assert.deepEqual(h.card.downloads, [code]);
  assert.doesNotMatch(readFileSync(join(h.stateDir, 'journal.log'), 'utf8'), /SECRET/);
  const bad = await h.call<any>('POST', '/profiles/downloads', { activationCode: 'not a code', updatedBy: 'operator' });
  assert.equal(bad.status, 400);
  assert.doesNotMatch(JSON.stringify(bad.body), /not a code/);
});

test('a profile is deleted only with its ICCID ending, and an enabled one is switched away from first', async () => {
  const h = await harness();
  const { a } = await mapNumbers(h);
  const wrong = await h.call<any>('POST', `/profiles/${a}/delete`, { iccidTail: '0000', updatedBy: 'operator' });
  assert.equal(wrong.status, 400);
  const ok = await h.call<any>('POST', `/profiles/${a}/delete`, { iccidTail: A.slice(-4), updatedBy: 'operator' });
  assert.equal(ok.status, 200);
  assert.equal(h.modem.activeIccid, B);
  assert.equal((await h.call<any>('GET', '/profiles')).body.profiles.length, 1);
});
