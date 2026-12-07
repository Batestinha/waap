import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  capture,
  carrierRuleBodySchema,
  effectiveRule,
  parseAmount,
  parseDate,
  type CarrierRuleBody
} from '../../../packages/telephony-protocol/src';
import { AtChannel, AtError } from '../../../packages/telephony/src/at';
import { lpacResult, parseChipInfo, parseProfileList } from '../../../packages/telephony/src/euicc';
import { decodeUssd, parseCusd } from '../../../packages/telephony/src/modem';
import { maskCodes, whatsAppCode } from '../../../packages/telephony/src/otp';
import { decodePdu, encodeSubmit, GSM7_DEFAULT, gsm7Septets, joinParts, packSeptets, type DeliverPdu } from '../../../packages/telephony/src/pdu';
import { runVisit, schedule, visitNeeded, type VisitPorts } from '../../../packages/telephony/src/retention';
import { newProfile, sameIccid, StateStore } from '../../../packages/telephony/src/store';
import { deliverPdu } from '../../../packages/telephony/test/fakes';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- PDUs -----------------------------------------------------------------------------------------

test('the GSM 7-bit default alphabet has 128 characters', () => {
  assert.equal([...GSM7_DEFAULT].length, 128);
});

test('decodes the classic SMS-DELIVER example (hellohello)', () => {
  // dreamfabric.com's SMS-DELIVER example: an abbreviated sender, GSM 7-bit, no header.
  const pdu = decodePdu('07917283010010F5040BC87238880900F10000993092516195800AE8329BFD4697D9EC37');
  assert.equal(pdu.kind, 'deliver');
  const d = pdu as DeliverPdu;
  assert.equal(d.text, 'hellohello');
  assert.equal(d.sender, '27838890001');
  assert.equal(d.alphabet, 'gsm7');
});

test('packs septets exactly as the published example does', () => {
  assert.equal(packSeptets(gsm7Septets('hellohello')!).toString('hex').toUpperCase(), 'E8329BFD4697D9EC37');
});

test('encodes the classic SMS-SUBMIT example, with a 24 h validity', () => {
  // dreamfabric.com's SMS-SUBMIT example, which uses validity AA (4 days); ours sends A7 (24 h).
  const pdu = encodeSubmit('46708251358', 'hellohello');
  assert.equal(pdu.hex, '0011000B916407281553F80000A70AE8329BFD4697D9EC37');
  assert.equal(pdu.tpduLength, 23);
});

test('encodes text outside the GSM alphabet as UCS-2 and refuses text longer than one SMS', () => {
  const pdu = encodeSubmit('351910000000', 'olá ã');
  assert.match(pdu.hex, /0008A7/);
  assert.throws(() => encodeSubmit('351910000000', 'ã'.repeat(71)));
  assert.throws(() => encodeSubmit('+351', 'x'));
});

test('decodes an alphanumeric WhatsApp sender, the timestamp, and UCS-2 Portuguese text', () => {
  const sentAt = new Date('2026-12-07T10:11:12Z');
  const d = decodePdu(deliverPdu({ sender: 'WhatsApp', alphanumeric: true, text: 'O seu código do WhatsApp: 123-456', ucs2: true, sentAt })) as DeliverPdu;
  assert.equal(d.sender, 'WhatsApp');
  assert.equal(d.senderType, 'alphanumeric');
  assert.equal(d.text, 'O seu código do WhatsApp: 123-456');
  assert.equal(d.sentAt, sentAt.toISOString());
});

test('decodes the extension table (€, brackets) and joins concatenated parts with fill bits', () => {
  const one = decodePdu(deliverPdu({ sender: '351910000001', text: 'Saldo: 5€ [ok] ', concat: { ref: 7, total: 2, seq: 1 } })) as DeliverPdu;
  const two = decodePdu(deliverPdu({ sender: '351910000001', text: 'valido ate 01-02-2027', concat: { ref: 7, total: 2, seq: 2 } })) as DeliverPdu;
  assert.deepEqual(one.concat, { ref: 7, total: 2, seq: 1 });
  assert.equal(one.text, 'Saldo: 5€ [ok] ');
  assert.equal(joinParts([two, one]).text, 'Saldo: 5€ [ok] valido ate 01-02-2027');
});

test('refuses PDUs that are not hex or end early', () => {
  assert.throws(() => decodePdu('zz'));
  assert.throws(() => decodePdu('0004'));
});

// ---- The AT channel -------------------------------------------------------------------------------

class ScriptPort {
  written: string[] = [];
  private listener: (chunk: string) => void = () => undefined;
  write(data: string) {
    this.written.push(data);
  }
  onData(listener: (chunk: string) => void) {
    this.listener = listener;
  }
  onClose() {}
  close() {}
  feed(text: string) {
    this.listener(text);
  }
}

test('AT: a URC during a command goes to listeners, the response to the command', async () => {
  const port = new ScriptPort();
  const at = new AtChannel(port);
  const urcs: string[] = [];
  at.onUrc((line) => urcs.push(line));
  const result = at.command('AT+CPIN?');
  port.feed('\r\n+CMTI: "ME",3\r\n\r\n+CPIN: READY\r\n\r\nOK\r\n');
  assert.deepEqual(await result, ['+CPIN: READY']);
  assert.deepEqual(urcs, ['+CMTI: "ME",3']);
});

test('AT: errors reject with the result code; commands queue one at a time', async () => {
  const port = new ScriptPort();
  const at = new AtChannel(port);
  const first = at.command('AT+QCCID');
  const second = at.command('AT+CSQ');
  assert.deepEqual(port.written, ['AT+QCCID\r']);
  port.feed('\r\n+CME ERROR: SIM not inserted\r\n');
  await assert.rejects(first, (e: unknown) => e instanceof AtError && /SIM not inserted/.test(e.result));
  assert.deepEqual(port.written, ['AT+QCCID\r', 'AT+CSQ\r']);
  port.feed('\r\n+CSQ: 20,99\r\n\r\nOK\r\n');
  assert.deepEqual(await second, ['+CSQ: 20,99']);
});

test('AT: a multi-line USSD reply stays one URC', async () => {
  const port = new ScriptPort();
  const at = new AtChannel(port);
  const urcs: string[] = [];
  at.onUrc((line) => urcs.push(line));
  port.feed('\r\n+CUSD: 0,"Saldo: 5,00 EUR\r\nValido ate 01-02-2027",15\r\n');
  assert.deepEqual(urcs, ['+CUSD: 0,"Saldo: 5,00 EUR\nValido ate 01-02-2027",15']);
  assert.deepEqual(parseCusd(urcs[0]!), { mode: 0, text: 'Saldo: 5,00 EUR\nValido ate 01-02-2027', dcs: 15 });
});

test('AT: SMS submit waits for the prompt, then sends the PDU and Ctrl-Z', async () => {
  const port = new ScriptPort();
  const at = new AtChannel(port);
  const result = at.command('AT+CMGS=23', { payload: '00ABCD' });
  port.feed('\r\n> ');
  assert.equal(port.written[1], '00ABCD\u001a');
  port.feed('\r\n+CMGS: 5\r\n\r\nOK\r\n');
  assert.deepEqual(await result, ['+CMGS: 5']);
});

test('AT: NO CARRIER between commands is a URC; during a dial it ends the dial', async () => {
  const port = new ScriptPort();
  const at = new AtChannel(port);
  const urcs: string[] = [];
  at.onUrc((line) => urcs.push(line));
  const csq = at.command('AT+CSQ');
  port.feed('\r\nNO CARRIER\r\n+CSQ: 1,99\r\nOK\r\n');
  assert.deepEqual(await csq, ['+CSQ: 1,99']);
  assert.deepEqual(urcs, ['NO CARRIER']);
  const dial = at.command('ATD+351910000000;', { responsePrefix: null });
  port.feed('\r\nNO CARRIER\r\n');
  await assert.rejects(dial, AtError);
});

test('USSD in UCS-2 hex decodes', () => {
  assert.equal(decodeUssd('00530061006C0064006F00200035002C00300030', 72), 'Saldo 5,00');
  assert.equal(decodeUssd('Saldo 5,00', 15), 'Saldo 5,00');
});

// ---- Codes ----------------------------------------------------------------------------------------

test('reads WhatsApp codes in English, Portuguese and Business wording', () => {
  assert.equal(whatsAppCode('WhatsApp', '<#> Your WhatsApp code: 123-456\nYou can also tap on this link to verify your phone: v.whatsapp.com/123456\nDon\'t share this code with others\n4sgLq1p5sV6'), '123456');
  assert.equal(whatsAppCode('WhatsApp', '<#> O seu código do WhatsApp Business: 654 321 Não partilhe este código'), '654321');
  assert.equal(whatsAppCode('12345', 'WhatsApp code 777888'), '777888');
});

test('never reads a carrier balance, a date or a promo as a WhatsApp code', () => {
  assert.equal(whatsAppCode('UZO', 'Saldo: 123,456 EUR valido ate 01-02-2027'), null);
  assert.equal(whatsAppCode('UZO', 'Carregue 10 EUR e fale no WhatsApp gratis ate 31-12-2026'), null);
  assert.equal(whatsAppCode('WhatsApp', 'Your account was logged in on a new device'), null);
});

test('masks codes for storing', () => {
  assert.equal(maskCodes('código 123-456 link v.whatsapp.com/123456'), 'código •••-••• link v.whatsapp.com/•••-•••');
});

// ---- lpac ---------------------------------------------------------------------------------------

test('lpac: the result line gives data or an error with its message', () => {
  const ok = '{"type":"progress","payload":{"code":0,"message":"es10c_get_profiles_info","data":null}}\n{"type":"lpa","payload":{"code":0,"message":"success","data":[{"iccid":"8935101000000000123","profileState":"enabled","profileNickname":null,"serviceProviderName":"UZO","profileName":"UZO","profileClass":"operational"}]}}\n';
  const list = parseProfileList(lpacResult(ok, 'profile list'));
  assert.deepEqual(list, [{ iccid: '8935101000000000123', enabled: true, nickname: null, serviceProvider: 'UZO', name: 'UZO', profileClass: 'operational' }]);
  assert.throws(() => lpacResult('{"type":"lpa","payload":{"code":-1,"message":"es10b_load_bound_profile_package","data":"profile already exists"}}', 'profile download'), /already exists/);
  assert.deepEqual(parseChipInfo({ eidValue: '890490', EuiccInfo2: { extCardResource: { freeNonVolatileMemory: 1234 } } }), { eid: '890490', freeBytes: 1234 });
});

// ---- Carrier rules and retention ------------------------------------------------------------------

/** A rule built in the test: the engine must take every number from it, none from code. */
function rule(patch: Partial<CarrierRuleBody> = {}): CarrierRuleBody {
  return carrierRuleBodySchema.parse({
    name: 'Test carrier',
    status: 'unconfirmed',
    source: 'test',
    inactivityDays: 50,
    marginDays: 10,
    visitEveryDays: 3,
    qualifyingEvents: ['call', 'sms', 'topup'],
    call: { minConnectedSeconds: 20, answerTimeoutSeconds: 30, target: { kind: 'configured-default' } },
    sms: { target: { kind: 'next-profile' }, text: 'ok' },
    ussd: { balanceCode: '*#100#', balanceRegex: 'Saldo:?\\s*(?<amount>[\\d.,]+)', validityRegex: 'ate (?<date>[\\d-]+)', ownNumberCode: null },
    data: null,
    chargeSms: { senders: ['UZO'], regex: null },
    proof: 'balance-drop',
    lowBalance: 2,
    topUp: null,
    ...patch
  });
}

const DAY = 24 * 60 * 60_000;

function store(): StateStore {
  const dir = mkdtempSync(join(tmpdir(), 'wabp-telephony-test-'));
  return new StateStore(join(dir, 'state.json'), join(dir, 'journal.log'));
}

test('rules: validation refuses impossible rules with the field named', () => {
  assert.throws(() => rule({ marginDays: 50 }), /margin/);
  assert.throws(() => rule({ qualifyingEvents: ['data'] }), /data settings/);
  assert.throws(() => rule({ ussd: { balanceCode: null, balanceRegex: null, validityRegex: null, ownNumberCode: null } }), /balance/);
  assert.throws(() => rule({ chargeSms: { senders: [], regex: '([' } }), /regular expression/);
  assert.throws(() => rule({ qualifyingEvents: ['call', 'call'] }), /twice/);
});

test('rules: a seed never overwrites an edited rule; an unedited seed follows the image', () => {
  const s = store();
  s.applySeeds({ a: rule(), b: rule() });
  s.putCarrier('a', rule({ inactivityDays: 99 }), 'operator');
  const changed = s.applySeeds({ a: rule({ inactivityDays: 70 }), b: rule({ inactivityDays: 70 }) });
  assert.deepEqual(changed, ['b']);
  assert.equal(s.carrier('a')!.rule.inactivityDays, 99);
  assert.equal(s.carrier('a')!.origin, 'edited');
  assert.equal(s.carrier('b')!.rule.inactivityDays, 70);
  assert.equal(s.carrier('b')!.version, 2);
});

test('rules: a profile override wins and is validated with the rule as a whole', () => {
  assert.equal(effectiveRule(rule(), { inactivityDays: 200 }).inactivityDays, 200);
  assert.throws(() => effectiveRule(rule(), { marginDays: 60 }));
});

test('schedule: due dates come from the rule; an edit moves them', () => {
  const s = store();
  s.applySeeds({ t: rule() });
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  p.carrier = 't';
  p.lastVisitAt = new Date(now.getTime() - DAY).toISOString();
  const carrier = s.carrier('t')!;
  let sched = schedule(p, { rule: carrier.rule, origin: 'seed' }, now);
  assert.equal(sched.dueAt!.toISOString(), new Date(now.getTime() - 5 * DAY).toISOString());
  assert.equal(sched.windowEndsAt!.toISOString(), new Date(now.getTime() + 5 * DAY).toISOString());
  assert.equal(sched.state, 'due');
  s.putCarrier('t', rule({ inactivityDays: 100 }), 'operator');
  sched = schedule(p, { rule: s.carrier('t')!.rule, origin: 'edited' }, now);
  assert.equal(sched.state, 'ok');
  assert.equal(sched.dueAt!.toISOString(), new Date(now.getTime() + 45 * DAY).toISOString());
  assert.equal(visitNeeded(p, { rule: s.carrier('t')!.rule, origin: 'edited' }, now), false);
  assert.equal(visitNeeded(p, { rule: s.carrier('t')!.rule, origin: 'edited' }, new Date(now.getTime() + 2 * DAY)), true);
  p.number = null;
  assert.equal(schedule(p, { rule: s.carrier('t')!.rule, origin: 'edited' }, now).state, 'not-configured');
});

function ports(overrides: Partial<VisitPorts> & { balances?: number[] } = {}): VisitPorts & { log: string[] } {
  const log: string[] = [];
  const balances = [...(overrides.balances ?? [])];
  return {
    log,
    ussd: async (code) => {
      log.push(`ussd ${code}`);
      const amount = balances.length > 1 ? balances.shift() : balances[0];
      return amount === undefined ? null : `Saldo: ${String(amount).replace('.', ',')} EUR valido ate 01-03-2027`;
    },
    call: async (number) => {
      log.push(`call ${number}`);
      return { completed: true, detail: 'call connected 22 s' };
    },
    sms: async (number) => {
      log.push(`sms ${number}`);
      return { completed: true, detail: 'SMS accepted' };
    },
    ping: async () => ({ completed: false, detail: 'no data' }),
    carrierSms: async () => false,
    target: (target) => (target.kind === 'configured-default' ? '351919999999' : '351910000002'),
    aborted: () => false,
    ...overrides
  };
}

test('retention: a due profile runs the first event; balance-drop proves it', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  const fake = ports({ balances: [5, 4.8] });
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, fake, () => now, { force: false });
  assert.deepEqual(fake.log, ['ussd *#100#', 'call 351919999999', 'ussd *#100#']);
  assert.equal(p.lastQualifyingEvent, 'call');
  assert.equal(p.lastQualifyingAt, now.toISOString());
  assert.equal(p.balance!.amount, 4.8);
  assert.equal(p.validUntil, '2027-03-01');
  assert.equal(p.retentionFailures, 0);
  assert.equal(s.state.events.at(-1)!.kind, 'retention-done');
});

test('retention: an event the balance does not prove falls through to the next one', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  const fake = ports({ balances: [5, 5, 5, 4.9] });
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, fake, () => now, { force: false });
  assert.deepEqual(fake.log.filter((l) => !l.startsWith('ussd')), ['call 351919999999', 'sms 351910000002']);
  assert.equal(p.lastQualifyingEvent, 'sms');
});

test('retention: nothing proved is a failure, then critical on the second', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, ports({ balances: [5] }), () => now, { force: false });
  assert.equal(p.retentionFailures, 1);
  assert.equal(s.state.events.at(-1)!.kind, 'retention-failed');
  assert.match(s.state.events.at(-1)!.message, /window ends in 5 days/);
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, ports({ balances: [5] }), () => new Date(now.getTime() + DAY), { force: false });
  assert.equal(p.retentionFailures, 2);
  assert.equal(s.state.events.at(-1)!.severity, 'critical');
  assert.equal(schedule(p, { rule: rule(), origin: 'seed' }, now).state, 'failed');
});

test('retention: a top-up counts when the rule lists it; low balance warns once a day', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  p.balance = { amount: 1, readAt: now.toISOString() };
  const fake = ports({ balances: [11] });
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, fake, () => now, { force: false });
  assert.equal(p.lastQualifyingEvent, 'topup');
  assert.equal(fake.log.some((l) => l.startsWith('call')), false);
  const low = ports({ balances: [1.5] });
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, low, () => now, { force: false });
  await runVisit(s, p, { rule: rule(), origin: 'seed' }, low, () => new Date(now.getTime() + 60_000), { force: false });
  assert.equal(s.state.events.filter((e) => e.kind === 'balance-low').length, 1);
});

test('retention: not due means only a visit, unless forced; event-completed needs no balance', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', now);
  p.number = '351910000001';
  const completed = rule({ proof: 'event-completed', ussd: { balanceCode: null, balanceRegex: null, validityRegex: null, ownNumberCode: null } });
  const fake = ports();
  await runVisit(s, p, { rule: completed, origin: 'seed' }, fake, () => now, { force: false });
  assert.deepEqual(fake.log, []);
  assert.equal(p.lastVisitAt, now.toISOString());
  await runVisit(s, p, { rule: completed, origin: 'seed' }, fake, () => now, { force: true });
  assert.deepEqual(fake.log, ['call 351919999999']);
  assert.equal(p.lastQualifyingEvent, 'call');
});

test('retention: proof none runs the event and warns it is unproven', async () => {
  const s = store();
  const now = new Date('2026-12-07T00:00:00Z');
  const p = newProfile('8935101000000000123', new Date(now.getTime() - 45 * DAY));
  p.number = '351910000001';
  await runVisit(s, p, { rule: rule({ proof: 'none' }), origin: 'seed' }, ports({ balances: [5] }), () => now, { force: false });
  assert.equal(s.state.events.at(-1)!.kind, 'retention-unproven');
});

test('patterns: amounts and dates in the usual shapes', () => {
  assert.equal(parseAmount('1.234,56'), 1234.56);
  assert.equal(parseAmount('12.34'), 12.34);
  assert.equal(parseAmount('5,00EUR'), 5);
  assert.equal(parseDate('31/12/2026'), '2026-12-31');
  assert.equal(parseDate('2027-01-05'), '2027-01-05');
  assert.equal(parseDate('31-02-2026'), null);
  assert.equal(capture('(\\d+)', 'abc 42', 'amount'), '42');
});

test('ICCIDs match despite padding and check digit, never on a shorter prefix', () => {
  assert.equal(sameIccid('8935101000000000123', '89351010000000001234'), true);
  assert.equal(sameIccid('8935101000000000123', '8935101000000000124'), false);
  assert.equal(sameIccid('893510100000000012', '89351010000000001234'), false);
});

test('the shipped seeds are valid rules and carry no numbers', () => {
  const seeds = JSON.parse(readFileSync(new URL('../carriers.seed.json', `file://${process.cwd()}/test/`), 'utf8')) as { carriers: Record<string, unknown> };
  for (const [id, body] of Object.entries(seeds.carriers)) {
    const parsed = carrierRuleBodySchema.parse(body);
    assert.equal(parsed.status, 'unconfirmed', id);
    assert.doesNotMatch(JSON.stringify(body), /\d{7,}/, id);
  }
});
