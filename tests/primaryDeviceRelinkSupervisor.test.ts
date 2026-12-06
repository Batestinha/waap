import { describe, expect, it } from 'vitest';
import {
  loggedOutProviders,
  parseRelinkState,
  PrimaryDeviceRelinkSupervisor,
  RELINK_DAILY_LIMIT,
  RELINK_STATE_KEY,
  relinkDecision,
  type RelinkSupervisorDeps
} from '../src/platform/operatorConsole/primaryDeviceRelinkSupervisor';

const MINUTE = 60_000;
const NUMBER = '+351 910 000 001';
const DIGITS = '351910000001';
const LOGGED_OUT_ERROR = 'Connect failure: 401: logged out from another device';
const BAILEYS_401 = 'Baileys connection cannot recover without operator action (401): Stream Errored (conflict)';

describe('loggedOutProviders', () => {
  const session = { wid: '351910000001@s.whatsapp.net', state: 'DISCONNECTED', lastError: null };

  it('reads whatsmeow from the session and the others from the running bot', () => {
    expect(loggedOutProviders({
      primaryProviderId: 'whatsmeow',
      session: { ...session, lastError: LOGGED_OUT_ERROR },
      runtimeProviders: [
        { providerId: 'baileys', state: 'unavailable', message: BAILEYS_401 }
      ]
    })).toEqual(['whatsmeow', 'baileys']);
  });

  it('ignores transient states and errors that relinking would not fix', () => {
    expect(loggedOutProviders({
      primaryProviderId: 'whatsmeow',
      session: { ...session, lastError: 'Connect failure: 503: service unavailable' },
      runtimeProviders: [
        { providerId: 'baileys', state: 'disconnected' },
        // Bots have no Web provider; the console viewer's Web device is never relinked through a bot.
        { providerId: 'web', state: 'unavailable', message: 'WhatsApp Web was logged out by WhatsApp (LOGOUT). Link it again.' },
        { providerId: 'baileys', state: 'unavailable', message: 'Baileys connection cannot recover without operator action (440): replaced' },
        { providerId: 'baileys', state: 'starting', message: BAILEYS_401 }
      ]
    })).toEqual([]);
    // A READY session is linked, whatever its old error says.
    expect(loggedOutProviders({ primaryProviderId: 'whatsmeow', session: { ...session, state: 'READY', lastError: LOGGED_OUT_ERROR }, runtimeProviders: [] })).toEqual([]);
  });
});

describe('relinkDecision', () => {
  it('backs off 0, 5 min, 30 min, 2 h, then 6 h, and stops at the daily limit', () => {
    const start = Date.parse('2026-12-06T00:00:00Z');
    expect(relinkDecision(undefined, start)).toEqual({ due: true });
    const record = { attempts: [new Date(start).toISOString()], streak: 1 };
    expect(relinkDecision(record, start + 4 * MINUTE)).toMatchObject({ due: false, reason: 'backoff', nextAt: start + 5 * MINUTE });
    expect(relinkDecision(record, start + 5 * MINUTE)).toEqual({ due: true });
    expect(relinkDecision({ ...record, streak: 2 }, start + 29 * MINUTE)).toMatchObject({ due: false, reason: 'backoff' });
    expect(relinkDecision({ ...record, streak: 4 }, start + 5 * 60 * MINUTE)).toMatchObject({ due: false, nextAt: start + 6 * 60 * MINUTE });
    expect(relinkDecision({ ...record, streak: 9 }, start + 6 * 60 * MINUTE)).toEqual({ due: true });
    const full = { attempts: Array.from({ length: RELINK_DAILY_LIMIT }, (_, i) => new Date(start + i * MINUTE).toISOString()), streak: 0 };
    expect(relinkDecision(full, start + 10 * 60 * MINUTE)).toMatchObject({ due: false, reason: 'daily-limit', nextAt: start + 24 * 60 * MINUTE });
    expect(relinkDecision(full, start + 24 * 60 * MINUTE + MINUTE)).toEqual({ due: true });
  });

  it('reads stored state defensively', () => {
    expect(parseRelinkState(null)).toEqual({ version: 1, providers: {}, pendingRestarts: [] });
    expect(parseRelinkState({ version: 1, providers: { 'a|web': { attempts: ['nope', '2026-12-06T00:00:00.000Z'], streak: -3 } }, pendingRestarts: [{ envFile: 1 }] }))
      .toEqual({ version: 1, providers: { 'a|web': { attempts: ['2026-12-06T00:00:00.000Z'], streak: 0 } }, pendingRestarts: [] });
  });
});

interface Harness {
  supervisor: PrimaryDeviceRelinkSupervisor;
  calls: string[];
  settings: Map<string, unknown>;
  clock: { now: number };
  session: { wid: string | null; state: string; lastError: string | null };
  runtimeProviders: Array<{ providerId: string; state: string; message?: string; ready: boolean; connected: boolean; role: string }>;
  providers: Record<string, { linked: boolean; canUnlink: boolean }>;
  device: { reachable: boolean; slots: Array<{ number: string | null; state: string }>; entry: 'entered' | 'refused' };
  logs: string[];
  audits: string[];
}

function harness(options: { desiredRunning?: boolean; workspace?: boolean; numberBusy?: (number: string) => boolean } = {}): Harness {
  const h = {
    calls: [] as string[],
    settings: new Map<string, unknown>(),
    clock: { now: Date.parse('2026-12-06T01:00:00Z') },
    session: { wid: '351910000001@s.whatsapp.net', state: 'READY', lastError: null as string | null },
    runtimeProviders: [] as Harness['runtimeProviders'],
    providers: { whatsmeow: { linked: true, canUnlink: true }, baileys: { linked: true, canUnlink: true } } as Record<string, { linked: boolean; canUnlink: boolean }>,
    device: { reachable: true, slots: [{ number: DIGITS, state: 'registered' }], entry: 'entered' as 'entered' | 'refused' },
    logs: [] as string[],
    audits: [] as string[]
  };
  let linking: { providerId: string; polls: number } | undefined;
  let entry: { providerId: string; at: number; outcome: 'entered' | 'refused'; reason?: string } | undefined;
  const deps: RelinkSupervisorDeps = {
    db: {
      runtimeBinding: {
        findMany: async () => (options.desiredRunning === false ? [] : [{
          id: 'binding-1',
          envFile: '.env.bot-1',
          whatsAppSessionId: 'session-1',
          account: { id: 'account-1', phoneNumber: NUMBER },
          whatsAppSession: { ...h.session, providerLinks: [{ providerId: 'whatsmeow', role: 'primary' }, { providerId: 'baileys', role: 'feature' }] }
        }])
      },
      botSetting: {
        findUnique: async ({ where }: { where: { key: string } }) => (h.settings.has(where.key) ? { key: where.key, valueJson: h.settings.get(where.key) } : null),
        upsert: async ({ where, update }: { where: { key: string }; update: { valueJson: unknown } }) => {
          h.settings.set(where.key, JSON.parse(JSON.stringify(update.valueJson)));
          return {};
        }
      }
    } as never,
    links: {
      isSessionLinking: () => {
        if (!linking) return false;
        linking.polls -= 1;
        if (linking.polls > 0) return true;
        h.providers[linking.providerId] = { linked: h.device.entry === 'entered', canUnlink: true };
        if (linking.providerId === 'whatsmeow' && h.device.entry === 'entered') h.session.lastError = null;
        linking = undefined;
        return false;
      },
      sessionState: async () => ({
        session: { providers: Object.entries(h.providers).map(([providerId, view]) => ({ providerId, ...view })) }
      }),
      unlinkProvider: async (_sessionId: string, input: unknown) => {
        const { providerId } = input as { providerId: string };
        h.calls.push(`unlink ${providerId}`);
        h.providers[providerId] = { linked: false, canUnlink: false };
        return {};
      },
      requestPairingCode: async (_sessionId: string, input: unknown) => {
        const request = input as { providerId: string; phoneNumber: string; resetAuth?: boolean; stopRunningRuntime?: boolean };
        h.calls.push(`code ${request.providerId}${request.resetAuth ? ' reset' : ''}${request.stopRunningRuntime ? ' stop' : ''}`);
        expect(request.phoneNumber).toBe(NUMBER);
        linking = { providerId: request.providerId, polls: 3 };
        entry = { providerId: request.providerId, at: h.clock.now, outcome: h.device.entry, ...(h.device.entry === 'refused' ? { reason: 'blocked' } : {}) };
        return {};
      },
      stopLinkSession: async () => {
        h.calls.push('stop linker');
        linking = undefined;
        return {};
      },
      primaryDeviceEntry: () => (entry ? { ...entry } : undefined),
      appendSessionLog: async () => undefined
    },
    runtimes: {
      whatsappConnectionStatus: async () => ({
        whatsAppSessionId: 'session-1',
        runtimeStatus: { transport: { mode: 'hybrid', fallbackActive: false, components: h.runtimeProviders } }
      }) as never,
      startBot: async (envFile: string) => {
        h.calls.push(`start ${envFile}`);
      }
    },
    device: {
      hello: async () => ({ protocols: [1], revision: 't', busy: false, device: { reachable: h.device.reachable, booted: true, androidUsers: [], whatsappVersion: null } }),
      inventory: async () => ({ slots: h.device.slots.map((slot, i) => ({ key: `u0a${i + 1}`, androidUser: 0, index: (i + 1) as 1 | 2, profileName: null, checkedAt: null, ...slot })) }) as never,
      linkCode: async (number: string, code: string) => {
        expect(number).toBe(DIGITS);
        h.calls.push(`device enters ${code.length}-char code`);
        return { result: 'entered', linkedDevices: 3 } as never;
      }
    },
    ...(options.workspace ? {
      workspace: async (sessionId: string, enterCode: (code: string) => Promise<void>) => {
        h.calls.push(`workspace ${sessionId}`);
        await enterCode('ABCD1234');
        return { status: 'linked', detail: '' };
      }
    } : {}),
    ...(options.numberBusy ? { numberBusy: options.numberBusy } : {}),
    audit: { record: async (entry) => { h.audits.push(entry.action); } },
    log: (line) => h.logs.push(line),
    now: () => h.clock.now,
    sleep: async (ms) => {
      h.clock.now += ms;
    }
  };
  return Object.assign(h, { supervisor: new PrimaryDeviceRelinkSupervisor(deps) });
}

describe('PrimaryDeviceRelinkSupervisor', () => {
  it('leaves linked accounts alone', async () => {
    const h = harness();
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'ready', ready: true, connected: true }];
    expect(await h.supervisor.tick()).toEqual({ waiting: [], restarted: [] });
    expect(h.calls).toEqual([]);
  });

  it('relinks a logged-out Baileys provider: clears its credentials, asks for a code, starts the bot again', async () => {
    const h = harness();
    h.providers.baileys = { linked: false, canUnlink: true };
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    const result = await h.supervisor.tick();
    expect(result.relinked).toEqual({ sessionId: 'session-1', results: { baileys: 'linked' } });
    expect(h.calls).toEqual(['unlink baileys', 'code baileys stop', 'start .env.bot-1']);
    const stored = parseRelinkState(h.settings.get(RELINK_STATE_KEY));
    expect(stored.pendingRestarts).toEqual([]);
    expect(stored.providers['session-1|baileys']).toMatchObject({ streak: 1, lastResult: 'linked' });
    expect(h.logs.join('\n')).not.toContain(DIGITS);
    expect(h.audits).toEqual(['operator_console.whatsapp.provider.auto_relinked']);
  });

  it('relinks the primary alone first, with fresh credentials', async () => {
    const h = harness();
    h.session.state = 'DISCONNECTED';
    h.session.lastError = LOGGED_OUT_ERROR;
    h.providers.whatsmeow = { linked: false, canUnlink: true };
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: false }];
    const result = await h.supervisor.tick();
    expect(result.relinked?.results).toEqual({ whatsmeow: 'linked' });
    expect(h.calls).toEqual(['code whatsmeow reset stop', 'start .env.bot-1']);
  });

  it('links the console workspace after relinking the primary, once the bot runs again', async () => {
    const h = harness({ workspace: true });
    h.session.state = 'DISCONNECTED';
    h.session.lastError = LOGGED_OUT_ERROR;
    h.providers.whatsmeow = { linked: false, canUnlink: true };
    const result = await h.supervisor.tick();
    expect(result.relinked?.results).toEqual({ whatsmeow: 'linked', 'console-workspace': 'linked' });
    expect(h.calls).toEqual(['code whatsmeow reset stop', 'start .env.bot-1', 'workspace session-1', 'device enters 8-char code']);
  });

  it('leaves the workspace alone when only a secondary provider was logged out, or the primary relink failed', async () => {
    const h = harness({ workspace: true });
    h.providers.baileys = { linked: false, canUnlink: false };
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    expect((await h.supervisor.tick()).relinked?.results).toEqual({ baileys: 'linked' });
    const failed = harness({ workspace: true });
    failed.device.entry = 'refused';
    failed.session.state = 'DISCONNECTED';
    failed.session.lastError = LOGGED_OUT_ERROR;
    failed.providers.whatsmeow = { linked: false, canUnlink: true };
    expect((await failed.supervisor.tick()).relinked?.results).toEqual({ whatsmeow: 'primary device refused (blocked)' });
    expect([...h.calls, ...failed.calls].filter((call) => call.startsWith('workspace'))).toEqual([]);
  });

  it('backs off when the primary device refuses, and still starts the bot again', async () => {
    const h = harness();
    h.device.entry = 'refused';
    h.providers.baileys = { linked: false, canUnlink: false };
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    expect((await h.supervisor.tick()).relinked?.results).toEqual({ baileys: 'primary device refused (blocked)' });
    expect(h.calls).toEqual(['code baileys stop', 'stop linker', 'start .env.bot-1']);
    h.calls.length = 0;
    h.clock.now += MINUTE;
    expect(await h.supervisor.tick()).toMatchObject({ waiting: [{ sessionId: 'session-1', providers: ['baileys'], reason: 'backoff or daily limit' }] });
    expect(h.calls).toEqual([]);
    h.clock.now += 5 * MINUTE;
    expect((await h.supervisor.tick()).relinked).toBeDefined();
  });

  it('does nothing for numbers the primary device does not hold, or holds logged out', async () => {
    const h = harness();
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    h.device.slots = [{ number: '351910000009', state: 'registered' }];
    expect(await h.supervisor.tick()).toEqual({ waiting: [], restarted: [] });
    h.device.slots = [{ number: DIGITS, state: 'logged-out' }];
    expect((await h.supervisor.tick()).waiting[0]?.reason).toContain('logged-out');
    h.device.reachable = false;
    expect((await h.supervisor.tick()).waiting[0]?.reason).toContain('not reachable');
    expect(h.calls).toEqual([]);
  });

  it('watches only bots that should be running', async () => {
    const h = harness({ desiredRunning: false });
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    expect(await h.supervisor.tick()).toEqual({ waiting: [], restarted: [] });
  });

  it('waits while the compatibility monitor holds its lease', async () => {
    const h = harness();
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    h.providers.baileys = { linked: false, canUnlink: true };
    h.settings.set('whatsappWeb.compatibility.lease.v1', { owner: 'monitor', until: h.clock.now + MINUTE });
    expect(await h.supervisor.tick()).toEqual({ waiting: [], restarted: [] });
    expect(h.calls).toEqual([]);
    h.clock.now += 2 * MINUTE;
    expect((await h.supervisor.tick()).relinked?.results).toEqual({ baileys: 'linked' });
    expect(h.calls).toEqual(['unlink baileys', 'code baileys stop', 'start .env.bot-1']);
  });

  it('waits while onboarding or a move works on the number, then relinks it where it is registered now', async () => {
    let busy = true;
    const h = harness({ numberBusy: (number) => busy && number === DIGITS });
    h.runtimeProviders = [{ providerId: 'baileys', role: 'feature', state: 'unavailable', message: BAILEYS_401, ready: false, connected: true }];
    h.providers.baileys = { linked: false, canUnlink: true };
    // After a move the number is listed twice: logged out where it was, registered where it went.
    h.device.slots = [{ number: DIGITS, state: 'logged-out' }, { number: DIGITS, state: 'registered' }];
    expect((await h.supervisor.tick()).waiting).toEqual([{ sessionId: 'session-1', providers: ['baileys'], reason: 'the primary device is connecting or moving the account' }]);
    expect(h.calls).toEqual([]);
    busy = false;
    expect((await h.supervisor.tick()).relinked?.results).toEqual({ baileys: 'linked' });
  });

  it('starts a bot that an interrupted relink left stopped', async () => {
    const h = harness();
    h.settings.set(RELINK_STATE_KEY, { version: 1, providers: {}, pendingRestarts: [{ envFile: '.env.bot-1', sessionId: 'session-1', since: '2026-12-06T00:50:00.000Z' }] });
    expect((await h.supervisor.tick()).restarted).toEqual(['.env.bot-1']);
    expect(h.calls).toEqual(['start .env.bot-1']);
    expect(parseRelinkState(h.settings.get(RELINK_STATE_KEY)).pendingRestarts).toEqual([]);
  });
});
