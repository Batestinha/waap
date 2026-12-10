import { describe, expect, it } from 'vitest';
import { PrimaryDeviceOnboardingService, type OnboardingView } from '../src/platform/operatorConsole/primaryDeviceOnboarding';
import { identityChoices, type IdentityChoice, type IdentityPlan, type IdentityStatus } from '../src/platform/operatorConsole/primaryDeviceIdentities';
import { DovecoteRequestError, DovecoteUnavailableError, WHATSAPP_CODE, type LeaseRequest } from '../src/platform/dovecote/client';

const DIGITS = '351910000002';

/** A slot as the sidecar lists it: its Android user, app and place come from its key (u10b2: user 10, Business, place 2). */
function shaped<S extends { key: string; androidUser?: number; app?: string; index?: number }>(slot: S): S & { androidUser: number; app: string; index: number } {
  return {
    ...slot,
    androidUser: slot.androidUser ?? Number(/^u(\d+)/.exec(slot.key)![1]),
    app: slot.app ?? (/^u\d+b/.test(slot.key) ? 'business' : 'whatsapp'),
    index: slot.index ?? Number(slot.key.slice(-1))
  };
}

interface Fake {
  service: PrimaryDeviceOnboardingService;
  calls: string[];
  /** The slot each registration asked for. */
  registeredSlots: Array<string | null>;
  /** The stored placement policy (primaryDevicePlacement.ts), as the setting holds it. */
  policy: unknown;
  audits: string[];
  logs: string[];
  device: {
    slots: Array<{ key: string; number: string | null; state: string; app?: string; androidUser?: number; index?: number; profileName?: string | null }>;
    afterVerify?: Fake['device']['slots'];
    registration: { state: string; channel: string | null; destination: string | null; automatic: boolean; error: string | null };
    entry: 'entered' | 'refused';
    wrongCodes: number;
  };
  providers: Record<string, { linked: boolean; canUnlink: boolean }>;
  /** The number's SIM in the Dovecote modem: the code WhatsApp's SMS brings, waiting to be collected. */
  sim: { code: string | null; arrives: boolean };
}

/**
 * Dovecote: `ready` holds the number and switches to it; `fails` cannot bring its profile up; `not-on-card` does not
 * hold it (or did not give it to the console); `down` does not answer.
 */
type DovecoteFake = 'ready' | 'fails' | 'not-on-card' | 'down';

/** `workspace`: the console workspace linker exists; `refused`: the device does not enter its code; `hang`: it waits for the abort;
 * `compat-busy`: a compatibility check has the profile for the first two tries; `compat-busy-forever`: it never lets go. */
/** `lostAccount`: the account's old session exists, unbound from it, and only its provider links still name it. */
/** `orphanBound`: besides, an older session no bot runs is still bound to the account, the most recently updated (12-06, MAG). */
function fake(options: { existingSession?: boolean; workspace?: 'linked' | 'refused' | 'hang' | 'compat-busy' | 'compat-busy-forever'; moveFails?: boolean; lostAccount?: boolean; orphanBound?: boolean;
  dovecote?: DovecoteFake; features?: string[]; identities?: HostFake } = {}): Fake {
  const f = {
    calls: [] as string[],
    registeredSlots: [] as Array<string | null>,
    policy: null as unknown,
    audits: [] as string[],
    logs: [] as string[],
    device: {
      slots: [{ key: 'u0a1', number: DIGITS, state: 'registered' }] as Fake['device']['slots'],
      registration: { state: 'starting', channel: null, destination: null, automatic: false, error: null } as Fake['device']['registration'],
      entry: 'entered' as 'entered' | 'refused',
      wrongCodes: 0
    } as Fake['device'],
    providers: {
      whatsmeow: { linked: false, canUnlink: false }
    } as Record<string, { linked: boolean; canUnlink: boolean }>,
    sim: { code: null as string | null, arrives: true }
  };
  let leasePolls = 0;
  let compatBusy = options.workspace === 'compat-busy' ? 2 : options.workspace === 'compat-busy-forever' ? Number.POSITIVE_INFINITY : 0;
  const leaseView = (state: string) => ({ id: '00000000-0000-4000-8000-0000000000aa', number: DIGITS, purpose: 'registration', profileId: 'p0123456789ab',
    state, detail: state === 'failed' ? 'The profile did not register on its network within 120 s.' : null, createdAt: new Date(now).toISOString(),
    readyAt: null, expiresAt: null, codeWaiting: false }) as never;
  let now = Date.parse('2026-12-06T02:00:00Z');
  let linking: { providerId: string; polls: number } | undefined;
  let entry: { providerId: string; at: number; outcome: 'entered' | 'refused'; reason?: string } | undefined;
  let session: string | null = options.existingSession ? 'session-old' : null;
  const registrationView = () => ({ id: '00000000-0000-4000-8000-000000000001', number: DIGITS, slot: 'u0b1', updatedAt: new Date(now).toISOString(), ...f.device.registration }) as never;
  const service = new PrimaryDeviceOnboardingService({
    db: {
      whatsAppSession: {
        findFirst: async () => (options.orphanBound
          ? { id: 'session-orphan', whatsAppAccountId: 'account-1' }
          : session && !options.lostAccount ? { id: session, whatsAppAccountId: 'account-1' } : null),
        findUnique: async () => (options.lostAccount
          ? { id: 'session-old', whatsAppAccountId: null, account: null }
          : { whatsAppAccountId: 'account-1', account: { phoneNumber: `+${DIGITS}` } })
      },
      whatsAppProviderLink: {
        findFirst: async () => (options.lostAccount ? { whatsAppSessionId: 'session-old', whatsAppAccountId: 'account-1' } : null)
      },
      whatsAppAccount: {
        // The console's accounts by number: the number this test connects is account-1's.
        findMany: async () => [{ id: 'account-1', phoneNumber: `+${DIGITS}` }],
        updateMany: async (query: { where: { verifiedAppPhone: string }; data: Record<string, null> }) => {
          f.calls.push(`forget app type of ${query.where.verifiedAppPhone === DIGITS ? 'the number' : 'another number'}`);
          expect(query.data).toEqual({ verifiedAppType: null, verifiedAppPhone: null, appTypeVerifiedAt: null });
          return { count: 1 };
        }
      },
      botSetting: {
        findUnique: async () => (f.policy ? { valueJson: f.policy } : null),
        upsert: async (query: { create: { valueJson: unknown } }) => {
          f.policy = query.create.valueJson;
          return {};
        }
      },
      runtimeBinding: {
        // The account's bot runs the old session, which lost its account.
        findFirst: async () => (options.orphanBound
          ? { whatsAppSessionId: 'session-old', whatsAppAccountId: 'account-1', whatsAppSession: { whatsAppAccountId: null } }
          : null),
        findMany: async (query: { where: { whatsAppSessionId: string } }) =>
          (query.where.whatsAppSessionId === 'session-old' ? [{ envFile: '.env.old-bot' }] : [])
      }
    } as never,
    runtimes: {
      startBot: async (envFile: string) => {
        f.calls.push(`start ${envFile}`);
      }
    },
    links: {
      linkNewSession: async (input: unknown) => {
        const request = input as Record<string, unknown>;
        // The account's one WhatsApp connection: no provider or primary-provider choice travels with the request.
        f.calls.push(`new session${'providerId' in request || 'primaryProviderId' in request ? ' with a provider choice' : ''}`);
        expect(request.phoneNumber).toBe(DIGITS);
        session = 'session-new';
        return { session: { whatsAppSessionId: session } };
      },
      sessionState: async () => ({ session: { providers: Object.entries(f.providers).map(([providerId, v]) => ({ providerId, ...v })) } }),
      requestPairingCode: async (sessionId: string, input: unknown) => {
        const request = input as { providerId: string; resetAuth?: boolean };
        f.calls.push(`code ${request.providerId} on ${sessionId}${request.resetAuth ? ' reset' : ''}`);
        linking = { providerId: request.providerId, polls: 2 };
        entry = { providerId: request.providerId, at: now, outcome: f.device.entry, ...(f.device.entry === 'refused' ? { reason: 'blocked' } : {}) };
        return {};
      },
      isSessionLinking: () => {
        if (!linking) return false;
        linking.polls -= 1;
        if (linking.polls > 0) return true;
        f.providers[linking.providerId] = { linked: f.device.entry === 'entered', canUnlink: true };
        linking = undefined;
        return false;
      },
      stopLinkSession: async () => {
        f.calls.push('stop linker');
        linking = undefined;
        return {};
      },
      primaryDeviceEntry: () => (entry ? { ...entry } : undefined)
    },
    device: {
      hello: async () => ({ protocols: [1], revision: 't', busy: false, device: { reachable: true, booted: true, androidUsers: [], whatsappVersion: null },
        ...(options.features ? { features: options.features } : {}) }),
      inventory: async () => ({ slots: f.device.slots.map(shaped) }) as never,
      verifyInventory: async () => {
        f.calls.push('verify inventory');
        return { slots: (f.device.afterVerify ?? f.device.slots).map(shaped) } as never;
      },
      register: async (number: string, displayName: string, slotKey?: string, requestedApp?: string, verifyBy?: string) => {
        f.registeredSlots.push(slotKey ?? null);
        // A move: the number is registered in the other app here, and the console named a slot of the app it moves to.
        const held = f.device.slots.map(shaped).find((s) => s.number === number && s.state === 'registered');
        const target = slotKey ? shaped({ key: slotKey }) : undefined;
        const app = requestedApp ?? (held && target && held.app !== target.app ? target.app : undefined);
        f.calls.push(`register ${displayName}${app ? ` in ${app}` : ''}${verifyBy ? ` by ${verifyBy}` : ''}`);
        // WhatsApp's SMS reaches the SIM when the modem holds the number.
        if (!app && options.dovecote === 'ready' && f.sim.arrives) f.sim.code = '123456';
        expect(number).toBe(DIGITS);
        // A move: the device reads WhatsApp's code in the app the number leaves.
        f.device.registration = app
          ? (options.moveFails
            ? { state: 'failed', channel: 'whatsapp-other-device', destination: null, automatic: true, error: 'WhatsApp Business showed a screen the device does not know.' }
            : { state: 'registered', channel: 'whatsapp-other-device', destination: null, automatic: true, error: null })
          : { state: 'code-required', channel: 'sms', destination: null, automatic: false, error: null };
        return registrationView();
      },
      registration: async () => registrationView(),
      submitCode: async (_id: string, code: string) => {
        f.calls.push(`submit code ${code.length}`);
        if (f.device.wrongCodes > 0) {
          f.device.wrongCodes -= 1;
          throw new Error('WhatsApp did not accept the code.');
        }
        f.device.registration = { ...f.device.registration, state: 'registered' };
        return registrationView();
      },
      submitPin: async () => registrationView(),
      linkCode: async (number: string, code: string) => {
        expect(number).toBe(DIGITS);
        f.calls.push(`device enters ${code.length}-char code`);
        return (options.workspace === 'refused'
          ? { result: 'refused', reason: 'blocked', message: 'To link a new device, first log out from an existing one.' }
          : { result: 'entered', linkedDevices: 3 }) as never;
      },
      cancelRegistration: async () => {
        f.calls.push('cancel registration');
        f.device.registration = { ...f.device.registration, state: 'canceled' };
        return registrationView();
      }
    },
    ...(options.workspace ? {
      workspace: async (sessionId: string, enterCode: (code: string) => Promise<void>, signal: AbortSignal,
        linkOptions?: { closeOpenWorkspace?: boolean; freshProfile?: boolean }) => {
        f.calls.push(`workspace ${sessionId}${linkOptions?.closeOpenWorkspace ? ' (close open)' : ''}${linkOptions?.freshProfile ? ' (fresh profile)' : ''}`);
        if (options.workspace === 'hang') {
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          throw signal.reason;
        }
        if (compatBusy > 0) {
          compatBusy -= 1;
          return { status: 'busy', reason: 'compatibility-check', detail: 'A compatibility check is running. Try again in a few minutes.' };
        }
        await enterCode('ABCD1234');
        return { status: 'linked', detail: 'The workspace is linked to the account.' };
      }
    } : {}),
    ...(options.dovecote ? {
      dovecote: {
        requestLease: async ({ number, purpose, expect: code, ttlMs }: LeaseRequest) => {
          expect(number).toBe(DIGITS);
          expect(code).toEqual(WHATSAPP_CODE);
          expect(ttlMs).toBeLessThanOrEqual(40 * 60_000);
          if (options.dovecote === 'not-on-card') throw new DovecoteRequestError(404, 'not-on-card', 'No profile on the card carries this number.');
          if (options.dovecote === 'down') throw new DovecoteUnavailableError('Dovecote is not reachable: ENOENT.');
          f.calls.push(`sim lease for ${purpose}`);
          leasePolls = 0;
          return leaseView('switching');
        },
        lease: async () => {
          leasePolls += 1;
          return leaseView(leasePolls < 2 ? 'attaching' : options.dovecote === 'fails' ? 'failed' : 'ready');
        },
        leaseCode: async () => {
          const code = f.sim.code;
          f.sim.code = null;
          return { code, receivedAt: code ? new Date(now).toISOString() : null, collected: false };
        },
        releaseLease: async () => {
          f.calls.push('release sim lease');
          return leaseView('released');
        }
      }
    } : {}),
    ...(options.identities ? { identities: options.identities.channel as never } : {}),
    audit: { record: async (record) => { f.audits.push(record.action); } },
    log: (line) => f.logs.push(line),
    clock: {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  });
  return Object.assign(f, { service });
}

/**
 * silver-rabbit-net as the console sees it (primaryDeviceIdentities.ts): `applies` puts each request in place at once
 * and reports it; otherwise it reports its pools but never applies anything.
 */
interface HostFake {
  requests: Array<{ mode: string; apps: Record<string, IdentityChoice> }>;
  status: IdentityStatus | null;
  channel: unknown;
}

function host(applies: boolean, free: number, identities: IdentityStatus['identities'] = {}): HostFake {
  const fresh = new Map<string, string>();
  const h: HostFake = {
    requests: [],
    status: { format: 1, at: '2026-12-06T02:00:00.000Z', applied: null, exits: { on: true, up: 4, free, whenFull: 'refuse' }, identities, problem: null },
    channel: null
  };
  h.channel = {
    status: async () => h.status,
    freshFor: (key: string) => {
      const token = `fresh-${fresh.size + 1}`;
      fresh.set(key, token);
      return token;
    },
    request: async (mode: string, plan: IdentityPlan) => {
      const apps = identityChoices(plan, fresh);
      const name = `request-${h.requests.length + 1}`;
      h.requests.push({ mode, apps });
      if (applies && h.status) {
        const reported = { ...h.status.identities };
        for (const [key, choice] of Object.entries(apps)) {
          reported[key] = { inScope: choice.identity === 'own', device: false, exit: null, direct: false, pinned: false, fresh: choice.fresh ?? null };
        }
        h.status = { ...h.status, applied: name, identities: reported };
      }
      return name;
    },
    applied: async (name: string, check: (status: IdentityStatus) => boolean, timeoutMs: number, sleep: (ms: number) => Promise<void>) => {
      for (let waited = 0; ; waited += 2_000) {
        if (h.status?.applied === name && check(h.status)) return h.status;
        if (waited >= timeoutMs) return null;
        await sleep(2_000);
      }
    }
  };
  return h;
}

async function until(f: Fake, id: string, done: (view: OnboardingView) => boolean): Promise<OnboardingView> {
  for (let i = 0; i < 2000; i += 1) {
    const view = f.service.get(id);
    if (done(view)) return view;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`stuck at ${f.service.get(id).state}`);
}

const finished = (view: OnboardingView) => ['done', 'failed', 'canceled'].includes(view.state);

describe('PrimaryDeviceOnboardingService', () => {
  it('links the WhatsApp connection of a number the primary device already holds', async () => {
    const f = fake();
    const started = await f.service.start({ phoneNumber: '+351 910 000 002', displayName: 'New bot' });
    expect(started).toMatchObject({ state: 'checking', phoneNumber: '+351910000002', displayName: 'New bot' });
    const view = await until(f, started.id, finished);
    expect(view.state).toBe('done');
    expect(view.providers).toEqual([{ providerId: 'whatsmeow', state: 'linked' }]);
    expect(view).toMatchObject({ whatsAppSessionId: 'session-new', whatsAppAccountId: 'account-1' });
    expect(f.calls).toEqual(['new session', 'code whatsmeow on session-new']);
    expect(f.audits).toEqual(['operator_console.whatsapp.account.onboarded']);
    expect(f.logs.join('\n')).not.toContain(DIGITS);
  });

  it('reuses the account session and skips a WhatsApp connection that is already linked', async () => {
    const f = fake({ existingSession: true });
    f.providers.whatsmeow = { linked: true, canUnlink: true };
    // A Baileys entry from before is never linked again.
    f.providers.baileys = { linked: false, canUnlink: true };
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Old bot' })).id, finished);
    expect(view.state).toBe('done');
    expect(view.providers).toEqual([{ providerId: 'whatsmeow', state: 'linked' }]);
    expect(f.calls).toEqual(['start .env.old-bot']);
  });

  it('replaces stale primary credentials of an account it connected before', async () => {
    const f = fake({ existingSession: true });
    f.providers.whatsmeow = { linked: false, canUnlink: true };
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Old bot' })).id, finished);
    expect(view.state).toBe('done');
    expect(f.calls[0]).toBe('code whatsmeow on session-old reset');
  });

  it('links an account the device holds from its session, without registering anything', async () => {
    const f = fake({ existingSession: true });
    f.device.slots = [{ key: 'u0b1', number: DIGITS, state: 'registered', app: 'business', profileName: 'Business name' }];
    f.providers.whatsmeow = { linked: true, canUnlink: true };
    const started = await f.service.connect({ whatsAppSessionId: 'session-old' });
    // The account's WhatsApp name on the device names the job.
    expect(started).toMatchObject({ state: 'checking', displayName: 'Business name' });
    expect(f.service.running()?.id).toBe(started.id);
    expect(f.service.holds(DIGITS)).toBe(true);
    const view = await until(f, started.id, finished);
    expect(view.state).toBe('done');
    expect(f.calls).toEqual(['start .env.old-bot']);
    expect(f.calls.some((call) => call.startsWith('register') || call === 'verify inventory')).toBe(false);
    expect(f.service.running()).toBeNull();
    expect(f.service.latestFor(DIGITS)?.id).toBe(started.id);
    expect(f.service.recent(1).map((job) => job.id)).toEqual([started.id]);
  });

  it('refuses to link an account the device does not hold or lost', async () => {
    const f = fake({ existingSession: true });
    f.device.slots = [];
    await expect(f.service.connect({ whatsAppSessionId: 'session-old' })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('does not hold this account') });
    f.device.slots = [{ key: 'u0a1', number: DIGITS, state: 'logged-out' }];
    await expect(f.service.connect({ whatsAppSessionId: 'session-old' })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('logged-out') });
    await expect(f.service.connect({})).rejects.toMatchObject({ statusCode: 400 });
    expect(f.calls).toEqual([]);
    expect(f.service.running()).toBeNull();
  });

  it('registers a number it does not hold, asking for the code WhatsApp sends', async () => {
    const f = fake();
    f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    f.device.wrongCodes = 1;
    const id = (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
    let view = await until(f, id, (v) => v.state === 'code-required');
    expect(view.code).toEqual({ channel: 'sms', destination: null });
    await expect(f.service.submitPin(id, { pin: '123456' })).rejects.toThrow('No PIN is needed now.');
    await expect(f.service.submitCode(id, { code: '12' })).rejects.toThrow('6-digit code');
    await f.service.submitCode(id, { code: '123-456' });
    view = await until(f, id, (v) => v.state === 'code-required' && Boolean(v.retryMessage));
    expect(view.retryMessage).toContain('did not accept');
    await f.service.submitCode(id, { code: '654321' });
    view = await until(f, id, finished);
    expect(view.state).toBe('done');
    expect(f.calls.slice(0, 4)).toEqual(['verify inventory', 'register New bot', 'submit code 6', 'submit code 6']);
    // The console names the place: the policy's app (WhatsApp Business), place 1 (12-07).
    expect(f.registeredSlots).toEqual(['u0b1']);
  });

  it('enters the code from the number\'s SIM when Dovecote\'s modem holds it, and releases the SIM after', async () => {
    const f = fake({ dovecote: 'ready' });
    f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    const id = (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
    const view = await until(f, id, finished);
    expect(view.state).toBe('done');
    expect(f.calls.slice(0, 5)).toEqual(['verify inventory', 'sim lease for WhatsApp registration', 'register New bot', 'submit code 6', 'release sim lease']);
    expect(f.audits).toEqual(['operator_console.dovecote.code_entered', 'operator_console.whatsapp.account.onboarded']);
    expect(f.logs.join('\n')).toContain("Entered WhatsApp's code for New bot from its SIM.");
    expect(f.logs.join('\n')).not.toContain(DIGITS);
    expect(f.logs.join('\n')).not.toContain('123456');
  });

  it('says the code comes from the SIM while it waits, and a person\'s code still counts', async () => {
    const f = fake({ dovecote: 'ready' });
    f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    f.sim.arrives = false;
    const id = (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
    const waiting = await until(f, id, (v) => v.state === 'code-required');
    expect(waiting.code).toEqual({ channel: 'sms', destination: null, source: 'sim' });
    await f.service.submitCode(id, { code: '654 321' });
    expect((await until(f, id, finished)).state).toBe('done');
    expect(f.calls.filter((c) => c.startsWith('submit code'))).toEqual(['submit code 6']);
    expect(f.calls).toContain('release sim lease');
    expect(f.audits).not.toContain('operator_console.dovecote.code_entered');
  });

  it('asks the device for an SMS only when the SIM is ready and the device knows how', async () => {
    const withFeature = fake({ dovecote: 'ready', features: ['verify-by-sms'] });
    withFeature.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    await until(withFeature, (await withFeature.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(withFeature.calls).toContain('register New bot by sms');

    const noFeature = fake({ dovecote: 'ready' });
    noFeature.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    await until(noFeature, (await noFeature.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(noFeature.calls).toContain('register New bot');

    const failed = fake({ dovecote: 'fails', features: ['verify-by-sms'] });
    failed.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    const id = (await failed.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
    const view = await until(failed, id, (v) => v.state === 'code-required');
    expect(view.code).toEqual({ channel: 'sms', destination: null });
    expect(failed.calls).toEqual(['verify inventory', 'sim lease for WhatsApp registration', 'release sim lease', 'register New bot']);
    expect(failed.logs.join('\n')).toContain("New bot's SIM did not come up");
    await failed.service.cancel(id);
  });

  it('falls back to a person\'s code without the SIM, and says so only when something is wrong', async () => {
    for (const dovecote of ['not-on-card', 'down'] as const) {
      const f = fake({ dovecote });
      f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
      const id = (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
      const view = await until(f, id, (v) => v.state === 'code-required');
      expect(view.code).toEqual({ channel: 'sms', destination: null });
      expect(f.calls).toEqual(['verify inventory', 'register New bot']);
      expect(f.logs.some((line) => line.includes('[dovecote]'))).toBe(dovecote === 'down');
      await f.service.cancel(id);
    }
  });

  it('releases the SIM when the onboarding is canceled while it waits for the code', async () => {
    const f = fake({ dovecote: 'ready' });
    f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    f.sim.arrives = false;
    const id = (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id;
    await until(f, id, (v) => v.state === 'code-required');
    await f.service.cancel(id);
    for (let i = 0; i < 50 && !f.calls.includes('release sim lease'); i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(f.calls).toContain('release sim lease');
  });

  it('accepts one onboarding at a time and checks its input', async () => {
    const f = fake();
    f.device.slots = [{ key: 'u0b1', number: null, state: 'free' }];
    await expect(f.service.start({ phoneNumber: 'abc', displayName: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(f.service.start({ phoneNumber: DIGITS, displayName: '' })).rejects.toMatchObject({ statusCode: 400 });
    const first = await f.service.start({ phoneNumber: DIGITS, displayName: 'First' });
    await expect(f.service.start({ phoneNumber: '351910000003', displayName: 'Second' })).rejects.toMatchObject({ statusCode: 409 });
    await until(f, first.id, (v) => v.state === 'code-required');
    const canceled = await f.service.cancel(first.id);
    expect(canceled.state).toBe('canceled');
    expect(f.calls).toContain('cancel registration');
    expect(f.service.latest()?.id).toBe(first.id);
    await expect(f.service.start({ phoneNumber: '351910000003', displayName: 'Second' })).resolves.toMatchObject({ state: 'checking' });
  });

  it('repairs only the named bot when the operator chooses its linked device', async () => {
    const f = fake({ existingSession: true, workspace: 'linked' });
    const job = await f.service.connect({ whatsAppSessionId: 'session-old', target: 'bot' });
    const result = await until(f, job.id, finished);
    expect(result).toMatchObject({ state: 'done', whatsAppSessionId: 'session-old', providers: [{ providerId: 'whatsmeow', state: 'linked' }] });
    expect(f.calls.some(call => call.startsWith('workspace '))).toBe(false);
  });

  it('links the console workspace last, after the bots run again', async () => {
    const f = fake({ existingSession: true, workspace: 'linked' });
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Old bot' })).id, finished);
    expect(view.state).toBe('done');
    expect(view.providers).toEqual([
      { providerId: 'whatsmeow', state: 'linked' },
      { providerId: 'console-workspace', state: 'linked' }
    ]);
    expect(f.calls.slice(-3)).toEqual(['start .env.old-bot', 'workspace session-old', 'device enters 8-char code']);
  });

  it('waits for a compatibility check that has the workspace, then links it (12-07)', async () => {
    const f = fake({ existingSession: true, workspace: 'compat-busy' });
    const id = (await f.service.connect({ whatsAppSessionId: 'session-old' })).id;
    const waiting = await until(f, id, (view) => view.providers.some((p) => p.providerId === 'console-workspace' && p.detail?.startsWith('Waiting')));
    expect(waiting.state).toBe('linking');
    expect(waiting.providers.find((p) => p.providerId === 'console-workspace'))
      .toEqual({ providerId: 'console-workspace', state: 'linking', detail: 'Waiting for a compatibility check of this account to finish.' });
    const view = await until(f, id, finished);
    expect(view.state).toBe('done');
    expect(view.providers.find((p) => p.providerId === 'console-workspace')).toEqual({ providerId: 'console-workspace', state: 'linked' });
    expect(f.calls.filter((call) => call.startsWith('workspace '))).toHaveLength(3);
  });

  it('gives up on a compatibility check that keeps the workspace past the wait, and says why', async () => {
    const f = fake({ existingSession: true, workspace: 'compat-busy-forever' });
    const view = await until(f, (await f.service.connect({ whatsAppSessionId: 'session-old' })).id, finished);
    expect(view.state).toBe('done');
    expect(view.providers.find((p) => p.providerId === 'console-workspace'))
      .toMatchObject({ state: 'failed', detail: 'busy: A compatibility check is running. Try again in a few minutes.' });
    // 20 minutes, asking every 20 s: 61 tries, then the step fails.
    expect(f.calls.filter((call) => call.startsWith('workspace '))).toHaveLength(61);
  });

  it('reports a workspace the device could not link without failing the onboarding', async () => {
    const f = fake({ workspace: 'refused' });
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(view.state).toBe('done');
    const workspace = view.providers.find((p) => p.providerId === 'console-workspace');
    expect(workspace).toMatchObject({ state: 'failed' });
    expect(workspace?.detail).toContain('first log out from an existing one');
    expect(f.audits).toEqual(['operator_console.whatsapp.account.onboarded']);
  });

  it('links a workspace on request, one device job at a time', async () => {
    const f = fake({ existingSession: true, workspace: 'linked' });
    await expect(f.service.linkWorkspaceNow({})).rejects.toMatchObject({ statusCode: 400 });
    const started = await f.service.linkWorkspaceNow({ whatsAppSessionId: 'session-old' });
    expect(started).toMatchObject({ whatsAppSessionId: 'session-old', state: 'linking' });
    for (let i = 0; i < 50 && f.service.workspaceLink('session-old')?.state === 'linking'; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(f.service.workspaceLink('session-old')).toMatchObject({ state: 'linked' });
    expect(f.calls).toEqual(['workspace session-old (close open)', 'device enters 8-char code']);
    expect(f.service.workspaceLink('session-other')).toBeNull();
  });

  it('keeps onboarding and a workspace link from sharing the device', async () => {
    const f = fake({ existingSession: true, workspace: 'hang' });
    await f.service.linkWorkspaceNow({ whatsAppSessionId: 'session-old' });
    await expect(f.service.start({ phoneNumber: DIGITS, displayName: 'Old bot' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.service.linkWorkspaceNow({ whatsAppSessionId: 'session-old' })).toMatchObject({ state: 'linking' });
    await expect(f.service.linkWorkspaceNow({ whatsAppSessionId: 'session-other' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('refuses a workspace link without a workspace linker', async () => {
    const f = fake();
    await expect(f.service.linkWorkspaceNow({ whatsAppSessionId: 'session-old' })).rejects.toMatchObject({ statusCode: 404 });
  });

  const slot = (key: string, number: string | null, state: string, profileName: string | null = null) => ({
    key, number, state, profileName, androidUser: Number(/^u(\d+)/.exec(key)![1]), app: key.includes('b') ? 'business' : 'whatsapp', index: Number(key.slice(-1))
  });

  it('moves an account to WhatsApp Business and links the WhatsApp connection and the workspace anew', async () => {
    const f = fake({ existingSession: true, workspace: 'linked' });
    f.device.slots = [slot('u0a1', '351910000009', 'registered'), slot('u0a2', DIGITS, 'registered', 'MAG bot'), slot('u0b1', null, 'free'), slot('u0b2', null, 'free')];
    // The console still shows the old links: WhatsApp ended them with the old registration.
    f.providers.whatsmeow = { linked: true, canUnlink: true };
    expect(await f.service.accountApp('session-old')).toEqual({ held: true, app: 'whatsapp', moveTo: ['business'], move: null });
    const started = await f.service.move({ whatsAppSessionId: 'session-old', app: 'business' });
    expect(started).toMatchObject({ moveTo: 'business', state: 'checking' });
    expect(f.service.holds(DIGITS)).toBe(true);
    await expect(f.service.start({ phoneNumber: '+351 910 000 007', displayName: 'Other' })).rejects.toMatchObject({ statusCode: 409 });
    const view = await until(f, started.id, finished);
    expect(view).toMatchObject({ state: 'done', moveTo: 'business', displayName: 'MAG bot' });
    expect(view.providers.map((p) => p.state)).toEqual(['linked', 'linked']);
    // The console's verified app type is forgotten once the number is registered in Business, before any link.
    expect(f.calls).toEqual(['verify inventory', 'register MAG bot in business', 'forget app type of the number', 'code whatsmeow on session-old reset',
      'start .env.old-bot', 'workspace session-old (close open) (fresh profile)', 'device enters 8-char code']);
    expect(f.audits).toEqual(['operator_console.whatsapp.account.moved_app']);
    expect(f.service.holds(DIGITS)).toBe(false);
    expect((await f.service.accountApp('session-old')).move).toMatchObject({ state: 'done', moveTo: 'business' });
  });

  it('after a move that failed once the device was registering, a connect links everything anew', async () => {
    const f = fake({ existingSession: true, workspace: 'linked', moveFails: true });
    f.device.slots = [slot('u0a2', DIGITS, 'registered', 'Test bot'), slot('u0b1', null, 'free')];
    f.providers.whatsmeow = { linked: true, canUnlink: true };
    const moved = await until(f, (await f.service.move({ whatsAppSessionId: 'session-old', app: 'business' })).id, finished);
    expect(moved.state).toBe('failed');
    // The device finished the registration after all (an operator walked a screen it did not know): the number is in
    // Business, and every saved link belongs to the registration that ended.
    f.device.slots = [slot('u0a2', null, 'free'), slot('u0b1', DIGITS, 'registered', 'Test bot')];
    f.calls.length = 0;
    const connected = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Test bot' })).id, finished);
    expect(connected.providers.map((p) => p.state)).toEqual(['linked', 'linked']);
    expect(f.calls).toEqual(['code whatsmeow on session-old reset', 'start .env.old-bot',
      'workspace session-old (close open) (fresh profile)', 'device enters 8-char code']);
    // Once linked anew, a later connect trusts the links again.
    f.calls.length = 0;
    await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Test bot' })).id, finished);
    expect(f.calls).toEqual(['start .env.old-bot', 'workspace session-old', 'device enters 8-char code']);
  });

  it('relinks the WhatsApp connection of a session that lost its account, on that session, and keeps the workspace', async () => {
    // A runtime started without usable primary credentials fell back to a QR code and unbound the session; its provider
    // links still say linked and still name it.
    const f = fake({ existingSession: true, workspace: 'linked', lostAccount: true });
    f.providers.whatsmeow = { linked: true, canUnlink: true };
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Test bot' })).id, finished);
    expect(view).toMatchObject({ state: 'done', whatsAppSessionId: 'session-old', whatsAppAccountId: 'account-1' });
    expect(view.providers.map((p) => p.state)).toEqual(['linked', 'linked']);
    expect(f.calls).toEqual(['code whatsmeow on session-old reset', 'start .env.old-bot',
      'workspace session-old', 'device enters 8-char code']);
    expect(f.calls.some((call) => call.startsWith('new session'))).toBe(false);
  });

  it("links the session the account's bot runs, not an older session still bound to the account", async () => {
    // 12-06: MAG's account kept five sessions from earlier links; onboarding linked the most recent of them, and MAG's bot,
    // on its own session (unbound by its QR fallback after the move), had no credentials.
    const f = fake({ existingSession: true, workspace: 'linked', lostAccount: true, orphanBound: true });
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'Test bot' })).id, finished);
    expect(view).toMatchObject({ state: 'done', whatsAppSessionId: 'session-old', whatsAppAccountId: 'account-1' });
    expect(f.calls.filter((call) => call.includes('session-orphan'))).toEqual([]);
    expect(f.calls).toContain('start .env.old-bot');
  });

  it('refuses a move the device cannot make', async () => {
    const already = fake({ existingSession: true });
    already.device.slots = [slot('u0b1', DIGITS, 'registered')];
    const there = await until(already, (await already.service.move({ whatsAppSessionId: 'session-old', app: 'business' })).id, finished);
    expect(there).toMatchObject({ state: 'failed', error: 'The account is already on WhatsApp Business.' });

    const older = fake({ existingSession: true });
    older.device.slots = [{ key: 'u0a1', number: DIGITS, state: 'registered' }];
    const old = await until(older, (await older.service.move({ whatsAppSessionId: 'session-old', app: 'business' })).id, finished);
    expect(old.error).toContain('no WhatsApp Business slots');
    expect(older.calls).toEqual(['verify inventory']);

    const full = fake({ existingSession: true });
    full.device.slots = [slot('u0a1', DIGITS, 'registered'), slot('u0b1', null, 'logged-out'), slot('u0b2', null, 'free')];
    expect(await full.service.accountApp('session-old')).toMatchObject({ held: true, app: 'whatsapp', moveTo: [] });
    const none = await until(full, (await full.service.move({ whatsAppSessionId: 'session-old', app: 'business' })).id, finished);
    expect(none.error).toContain('No WhatsApp Business place can take another account.');
    expect(none.error).toContain('WhatsApp Business on Android user 0 (owner) has no free place.');

    await expect(full.service.move({ whatsAppSessionId: 'session-old', app: 'telegram' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('finds a moved number where it is registered now', async () => {
    const f = fake({ existingSession: true });
    // Listed first: the WhatsApp slot the number left.
    f.device.slots = [slot('u0a2', DIGITS, 'logged-out'), slot('u0b1', DIGITS, 'registered')];
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'MAG bot' })).id, finished);
    expect(view.state).toBe('done');
    expect(f.calls).not.toContain('verify inventory');
    expect(f.calls.some((call) => call.startsWith('register'))).toBe(false);
  });

  it('stops when the primary device refuses the WhatsApp connection link', async () => {
    const f = fake();
    f.device.entry = 'refused';
    const view = await until(f, (await f.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(view.state).toBe('failed');
    expect(view.error).toContain('primary device refused (blocked)');
    expect(view.error).toContain("Its Connection tab can link it again");
    expect(view.providers.map((p) => p.state)).toEqual(['failed']);
    expect(f.calls).toEqual(['new session', 'code whatsmeow on session-new', 'stop linker']);
  });

  it('registers a new number where the placement policy puts it (12-07)', async () => {
    const layout = () => [slot('u0a1', '351910000009', 'registered'), slot('u0a2', null, 'free'), slot('u0b1', null, 'free'), slot('u0b2', null, 'free'),
      slot('u10a1', null, 'free'), slot('u10a2', null, 'free'), slot('u10b1', null, 'free'), slot('u10b2', null, 'free')];
    // The defaults: WhatsApp Business, the owner first.
    const byDefault = fake();
    byDefault.device.slots = layout();
    await until(byDefault, (await byDefault.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(byDefault.registeredSlots).toEqual(['u0b1']);

    // WhatsApp, one account per app, as a policy saved before 12-08 says it: the owner's WhatsApp holds one already, so
    // the work profile's takes it.
    const isolated = fake();
    isolated.device.slots = layout();
    isolated.policy = { appPreference: 'whatsapp', accountsPerApp: 1, accounts: {}, revision: 3, updatedAt: '2026-12-07T12:00:00.000Z' };
    await until(isolated, (await isolated.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(isolated.registeredSlots).toEqual(['u10a1']);

    // The connection's own choice wins over the policy.
    const chosen = fake();
    chosen.device.slots = layout();
    chosen.policy = { businessShare: 0, appSharing: 'always', accounts: {}, revision: 1, updatedAt: null };
    await until(chosen, (await chosen.service.start({ phoneNumber: DIGITS, displayName: 'New bot', app: 'business' })).id, (view) => view.state === 'code-required');
    expect(chosen.registeredSlots).toEqual(['u0b1']);

    // 20 % Business: one WhatsApp account and none in Business, so WhatsApp keeps the mix closest. Sharing only when
    // out of room: the work profile's WhatsApp, an app of its own, before the owner's, which holds one.
    const spread = fake();
    spread.device.slots = layout();
    spread.policy = { businessShare: 20, appSharing: 'when-full', accounts: {}, revision: 1, updatedAt: null };
    await until(spread, (await spread.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(spread.registeredSlots).toEqual(['u10a1']);
  });

  it('gives a new account an app with an identity of its own, and registers only once the host has applied it (12-08)', async () => {
    const layout = () => [slot('u0a1', '351910000009', 'registered'), slot('u0a2', null, 'free'), slot('u0b1', null, 'free'), slot('u0b2', null, 'free'),
      slot('u10a1', null, 'free'), slot('u10a2', null, 'free'), slot('u10b1', null, 'free'), slot('u10b2', null, 'free')];
    const until_ = { businessShare: 0, appSharing: 'always', separateIdentities: 'until-full', accounts: {}, revision: 1, updatedAt: null };

    // Until the pools run out, one exit free: the work profile's WhatsApp, an app of its own, gets the identity, and
    // the owner's WhatsApp, which holds an account, is not shared while it has room.
    const applying = host(true, 1);
    const own = fake({ identities: applying });
    own.device.slots = layout();
    own.policy = until_;
    await until(own, (await own.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(own.registeredSlots).toEqual(['u10a1']);
    expect(applying.requests.at(-1)).toMatchObject({ mode: 'until-full', apps: { 'com.whatsapp@10': { identity: 'own' } } });
    expect(own.logs.some((line) => line.includes('WhatsApp on Android user 10: an identity of its own before the account comes'))).toBe(true);

    // The app had an identity an account used before: it gets a new one first.
    const used = host(true, 1, { 'com.whatsapp@10': { inScope: true, device: true, exit: 'pt-lis-wg-201', direct: false, pinned: false } });
    const anew = fake({ identities: used });
    anew.device.slots = layout();
    anew.policy = until_;
    await until(anew, (await anew.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(used.requests.at(-1)?.apps['com.whatsapp@10']).toEqual({ identity: 'own', fresh: 'fresh-1' });
    expect(anew.logs.some((line) => line.includes('made anew'))).toBe(true);

    // Always, and the host never applies the request: nothing is registered.
    const silent = host(false, 1);
    const waits = fake({ identities: silent });
    waits.device.slots = layout();
    waits.policy = { ...until_, separateIdentities: 'always' };
    const failed = await until(waits, (await waits.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(failed.state).toBe('failed');
    expect(failed.error).toContain('The host did not give WhatsApp on Android user 10');
    expect(waits.registeredSlots).toEqual([]);

    // Never (the default), and a host that does not apply requests: an app without an identity needs nothing from it.
    // The owner's WhatsApp is full, so the account goes to the work profile's, which has none.
    const ownerFull = () => [slot('u0a1', '351910000009', 'registered'), slot('u0a2', '351910000008', 'registered'), ...layout().slice(2)];
    const stuck = host(false, 1);
    const plain = fake({ identities: stuck });
    plain.device.slots = ownerFull();
    plain.policy = { ...until_, separateIdentities: 'never' };
    await until(plain, (await plain.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, (view) => view.state === 'code-required');
    expect(plain.registeredSlots).toEqual(['u10a1']);
    expect(stuck.requests.at(-1)?.apps['com.whatsapp@10']).toEqual({ identity: 'none' });

    // Never, and the empty app still has an identity the host cannot take away: nothing is registered, and the
    // connection says what the host says.
    const blocked = host(false, 1, { 'com.whatsapp@10': { inScope: true, device: true, exit: 'pt-lis-wg-201', direct: false, pinned: false } });
    blocked.status = { ...blocked.status!, problem: 'use.toml\'s [random] apps is not "console"' };
    const keeps = fake({ identities: blocked });
    keeps.device.slots = ownerFull();
    keeps.policy = { ...until_, separateIdentities: 'never' };
    const told = await until(keeps, (await keeps.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(told.error).toContain('The host says: use.toml\'s [random] apps is not "console"');
    expect(keeps.registeredSlots).toEqual([]);

    // Always, and no exit free: no app, and none shared.
    const full = fake({ identities: host(true, 0) });
    full.device.slots = layout();
    full.policy = { ...until_, separateIdentities: 'always' };
    const refused = await until(full, (await full.service.start({ phoneNumber: DIGITS, displayName: 'New bot' })).id, finished);
    expect(refused.error).toContain('has no identity of its own ready: every exit has an identity');
    expect(full.registeredSlots).toEqual([]);
  });

  it("follows an account's own app, and goes to the other app only when the account allows it", async () => {
    const own = fake({ existingSession: true });
    own.device.slots = [slot('u0a1', '351910000009', 'registered'), slot('u0a2', null, 'free'), slot('u0b1', null, 'free')];
    own.policy = { businessShare: 100, appSharing: 'always', accounts: { 'account-1': { app: 'whatsapp' } }, revision: 1, updatedAt: null };
    await until(own, (await own.service.start({ phoneNumber: DIGITS, displayName: 'Bot' })).id, (view) => view.state === 'code-required');
    expect(own.registeredSlots).toEqual(['u0a2']);

    // An account that never shares does not go beside the one WhatsApp holds.
    const alone = fake({ existingSession: true });
    alone.device.slots = [slot('u0a1', '351910000009', 'registered'), slot('u0a2', null, 'free'), slot('u0b1', null, 'free')];
    alone.policy = { businessShare: 100, appSharing: 'always', accounts: { 'account-1': { app: 'whatsapp', appSharing: 'never' } }, revision: 1, updatedAt: null };
    const kept = await until(alone, (await alone.service.start({ phoneNumber: DIGITS, displayName: 'Bot' })).id, finished);
    expect(kept.error).toContain('WhatsApp on Android user 0 (owner) holds an account, and this account never shares an app.');
    expect(alone.registeredSlots).toEqual([]);

    const full = () => [slot('u0a1', '351910000009', 'registered'), slot('u0a2', null, 'free'), slot('u0b1', '351910000008', 'registered'), slot('u0b2', '351910000007', 'registered')];
    const strict = fake({ existingSession: true });
    strict.device.slots = full();
    const refused = await until(strict, (await strict.service.start({ phoneNumber: DIGITS, displayName: 'Bot' })).id, finished);
    expect(refused).toMatchObject({ state: 'failed' });
    expect(refused.error).toContain('WhatsApp Business on Android user 0 (owner) has no free place.');
    expect(strict.registeredSlots).toEqual([]);

    const flexible = fake({ existingSession: true });
    flexible.device.slots = full();
    flexible.policy = { businessShare: 100, appSharing: 'always', accounts: { 'account-1': { otherApp: true } }, revision: 1, updatedAt: null };
    await until(flexible, (await flexible.service.start({ phoneNumber: DIGITS, displayName: 'Bot' })).id, (view) => view.state === 'code-required');
    expect(flexible.registeredSlots).toEqual(['u0a2']);
  });

  it('moves a critical account only after a confirmation, and only to a user that starts with Android', async () => {
    const f = fake({ existingSession: true });
    f.policy = { businessShare: 100, appSharing: 'always', accounts: { 'account-1': { critical: 'Sign-in codes for the member site' } }, revision: 1, updatedAt: null };
    // User 10's kind is not known (the device does not say), so it takes no critical account.
    f.device.slots = [slot('u0a1', DIGITS, 'registered', 'Critical bot'), slot('u10b1', null, 'free'), slot('u10b2', null, 'free')];
    await expect(f.service.move({ whatsAppSessionId: 'session-old', app: 'business' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Sign-in codes for the member site') });
    expect(f.service.running()).toBeNull();
    expect(await f.service.accountApp('session-old')).toMatchObject({ held: true, app: 'whatsapp', moveTo: [] });
    const refused = await until(f, (await f.service.move({ whatsAppSessionId: 'session-old', app: 'business', confirmCritical: true })).id, finished);
    expect(refused.error).toContain('It is not known whether Android user 10 starts with Android, so it takes no critical account.');
    expect(f.registeredSlots).toEqual([]);

    // On the owner it may go, once confirmed.
    f.device.slots = [slot('u0a1', DIGITS, 'registered', 'Critical bot'), slot('u0b1', null, 'free')];
    const moved = await until(f, (await f.service.move({ whatsAppSessionId: 'session-old', app: 'business', confirmCritical: true })).id, finished);
    expect(f.registeredSlots).toEqual(['u0b1']);
    expect(moved.moveTo).toBe('business');
  });
});
