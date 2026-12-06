import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WhatsAppProviderLinkStatus, WhatsAppSessionState } from '@prisma/client';
import {
  baileysAuthHasRegisteredCredentials,
  OperatorConsoleWhatsAppLinkService
} from '../src/platform/operatorConsole/whatsappLinkService';
import { identityAddressResolution } from './identityAddressTestDouble';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: vi.fn(() => new EventEmitter())
  };
});

describe('OperatorConsoleWhatsAppLinkService', () => {
  const profileName = 'Test link profile';

  it('marks orphaned active session linking state disconnected during startup recovery', async () => {
    const db = linkDbFixture();
    db.rows.set('active', sessionRow({ id: 'active', state: WhatsAppSessionState.QR_WAITING }));
    db.rows.set('ready', sessionRow({ id: 'ready', state: WhatsAppSessionState.READY }));
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {} as never, db as never);

    await expect(service.recoverOrphanedSessions()).resolves.toBe(1);

    expect(db.rows.get('active')).toMatchObject({
      state: WhatsAppSessionState.DISCONNECTED,
      lastError: 'Linker process was not active after operator console startup. Start linking again.'
    });
    expect(db.rows.get('active')?.logs).toContain('Marked stale WhatsApp session linking state disconnected during operator console startup.');
    expect(db.rows.get('ready')?.state).toBe(WhatsAppSessionState.READY);
  });

  it('fails an orphaned secondary-provider link without downgrading the linked primary session', async () => {
    const db = linkDbFixture({
      wid: '351111111111@c.us',
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    Object.assign(db.rows.get('session-a')!, { state: WhatsAppSessionState.STARTING });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKING,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {} as never, db as never);

    await expect(service.recoverOrphanedSessions()).resolves.toBe(2);

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      lastError: null
    });
    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.ERROR,
      lastError: 'Linker process was not active after operator console startup. Start linking again.'
    });
    expect(db.rows.get('session-a')?.logs).toContain('Recovered the primary WhatsApp session after an orphaned secondary-provider linker.');
  });

  it('removes expired QR and pairing codes when the linker disconnects', async () => {
    const child = new EventEmitter();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = { runningRuntimesForSession: vi.fn(async () => []), stopBot: vi.fn() };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);
    await service.startSessionLink('session-a');
    Object.assign(db.rows.get('session-a')!, {
      qrCodeJson: { value: 'expired-qr' }, pairingCodeJson: { code: 'OLD12345' }, lastQrAt: new Date()
    });
    child.emit('message', { type: 'disconnected', reason: 'WhatsApp QR code expired; start linking again' });
    await flushPromises();
    expect(db.rows.get('session-a')).toMatchObject({ state: WhatsAppSessionState.DISCONNECTED, lastQrAt: null });
    expect(db.rows.get('session-a')?.qrCodeJson).not.toEqual({ value: 'expired-qr' });
    expect(db.rows.get('session-a')?.pairingCodeJson).not.toEqual({ code: 'OLD12345' });
  });

  it('requires explicit runtime stop confirmation before linking a running session', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => [{ envFile: '.env.session-a', runtimeBindingId: 'binding-a', whatsAppAccountId: 'profile-a' }]),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a')).rejects.toThrow('Confirm runtime stop before linking');

    expect(profiles.stopBot).not.toHaveBeenCalled();
    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('stops running session runtimes before linking when confirmed', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn()
        .mockResolvedValueOnce([{ envFile: '.env.session-a', runtimeBindingId: 'binding-a', whatsAppAccountId: 'profile-a' }])
        .mockResolvedValueOnce([]),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a', { stopRunningRuntime: true })).resolves.toMatchObject({
      stoppedRuntimes: [{ envFile: '.env.session-a', runtimeBindingId: 'binding-a', whatsAppAccountId: 'profile-a' }],
      session: { whatsAppSessionId: 'session-a', state: WhatsAppSessionState.STARTING, active: true }
    });

    expect(profiles.stopBot).toHaveBeenCalledWith('.env.session-a');
    expect(vi.mocked(fork)).toHaveBeenCalled();
  });

  it('uses a one-shot linker when starting provider linking for an already linked session', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a')).resolves.toMatchObject({
      session: { whatsAppSessionId: 'session-a', state: WhatsAppSessionState.STARTING, active: true }
    });

    const linkerEnv = vi.mocked(fork).mock.calls.at(-1)?.[2]?.env;
    expect(linkerEnv).toMatchObject({ SESSION_LINKER_MODE: 'link' });
    expect(linkerEnv).not.toHaveProperty('SESSION_LINKER_EXIT_ON_READY');
  });

  it('starts primary relinking with fresh whatsmeow auth for a known account', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({
      wid: '351912345678@c.us',
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351912345678',
      accountWid: '351912345678@c.us'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { whatsAppAccountId: 'account-a', resetAuth: true });

    expect(vi.mocked(fork)).toHaveBeenCalledWith(
      expect.any(String),
      [],
      expect.objectContaining({
        env: expect.objectContaining({
          WA_WHATSMEOW_RESET_AUTH_ON_START: 'true',
          WA_PAIRING_PHONE_NUMBER: '351912345678',
          SESSION_LINKER_MODE: 'link',
          SESSION_LINKER_PROVIDER_ID: 'whatsmeow'
        })
      })
    );
  });

  it('does not rederive a relink phone from a stored WID without provider evidence', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({
      wid: '351912345678@c.us',
      whatsAppAccountId: 'account-a',
      accountWid: '351912345678@c.us'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink(
      'session-a',
      { whatsAppAccountId: 'account-a', resetAuth: true }
    )).rejects.toThrow('requires a known WhatsApp account number');

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('refuses a fresh auth reset for an account that has never been linked', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({
      wid: null,
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351912345678',
      accountWid: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a', {
      whatsAppAccountId: 'account-a',
      resetAuth: true
    })).rejects.toThrow('requires a previously linked WhatsApp identity');

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('starts a provider-targeted linker for Baileys feature QR linking', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ whatsAppAccountId: 'account-a' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: 'session-a',
        state: WhatsAppSessionState.STARTING,
        active: true,
        activeProviderId: 'baileys'
      }
    });

    const linkerEnv = vi.mocked(fork).mock.calls.at(-1)?.[2]?.env;
    expect(linkerEnv).toMatchObject({
      SESSION_LINKER_MODE: 'link',
      SESSION_LINKER_PROVIDER_ID: 'baileys'
    });
    expect(linkerEnv).not.toHaveProperty('SESSION_LINKER_EXIT_ON_READY');
    expect(linkerEnv).toMatchObject({
      BOT_ENV_FILE: '/dev/null',
      WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow',
      WA_WEB_FEATURE_START_TIMEOUT_MS: '600000',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
      BOT_INTERNAL_ADMIN_TOKEN_FILE: ''
    });
  });

  it('passes the operator-selected primary provider to a secondary-provider linker', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ whatsAppAccountId: 'account-a' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', {
      providerId: 'baileys',
      primaryProviderId: 'baileys',
      whatsAppAccountId: 'account-a'
    });

    expect(vi.mocked(fork).mock.calls.at(-1)?.[2]?.env).toMatchObject({
      SESSION_LINKER_PROVIDER_ID: 'baileys',
      WA_PRIMARY_TRANSPORT_PROVIDER: 'baileys'
    });
  });

  it('coalesces concurrent starts for the same WhatsApp session', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ whatsAppAccountId: 'account-a' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    const [first, second] = await Promise.all([
      service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' }),
      service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' })
    ]);

    expect(first).toMatchObject({ session: { active: true, activeProviderId: 'baileys' } });
    expect(second).toMatchObject({ session: { active: true, activeProviderId: 'baileys' } });
    expect(vi.mocked(fork)).toHaveBeenCalledTimes(1);
  });

  it('rejects secondary-provider linking before a WhatsApp account exists', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.startSessionLink('session-a', { providerId: 'baileys' })).rejects.toThrow(
      'Secondary provider linking requires a WhatsApp account'
    );

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('keeps phone-only linked accounts from storing phone numbers as display names', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.linkNewSession({
      primaryProviderId: 'whatsmeow',
      phoneNumber: '+351 999 000 101'
    })).resolves.toMatchObject({
      session: { state: WhatsAppSessionState.STARTING, activeProviderId: 'whatsmeow' }
    });

    const account = [...db.accounts.values()].find((row) => row.phoneNumber === '351999000101');
    expect(account).toMatchObject({
      phoneNumber: '351999000101',
      displayName: null
    });
  });

  it('requests account pairing codes from the whatsmeow linker provider by default', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    replyToPairingCodeRequests(child);
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    await expect(service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' })).resolves.toMatchObject({
      session: { whatsAppSessionId: 'session-a', active: true }
    });

    expect(child.send).toHaveBeenCalledWith({
      type: 'requestPairingCode',
      requestId: expect.any(String),
      providerId: 'whatsmeow',
      phoneNumber: '351912345678',
      showNotification: true,
      intervalMs: 180000
    });
    expect(db.rows.get('session-a')?.logs).toContain('Requested whatsmeow pairing code for ********5678.');
  });

  it('waits for the matching pairing code response and ignores stale responses', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    let completed = false;
    const request = service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' })
      .then((result) => {
        completed = true;
        return result;
      });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    const sent = child.send.mock.calls[0]?.[0] as { requestId: string };

    child.emit('message', {
      type: 'pairingCode',
      requestId: 'stale-request',
      providerId: 'whatsmeow',
      code: 'STALE123',
      receivedAt: '2026-06-30T00:03:00.000Z',
      expiresAt: '2026-06-30T00:06:00.000Z'
    });
    await flushPromises();
    expect(completed).toBe(false);

    child.emit('message', {
      type: 'pairingCode',
      requestId: sent.requestId,
      providerId: 'whatsmeow',
      code: 'ABCD1234',
      receivedAt: '2026-06-30T00:04:00.000Z',
      expiresAt: '2026-06-30T00:07:00.000Z'
    });

    await expect(request).resolves.toMatchObject({
      session: {
        state: WhatsAppSessionState.PAIRING_CODE_WAITING,
        pairingCode: {
          code: 'ABCD1234',
          providerId: 'whatsmeow'
        }
      }
    });
  });

  it('accepts console pairing-code requests immediately and exposes their pending state', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    await expect(service.requestPairingCode('session-a', {
      phoneNumber: '+351 912 345 678',
      waitForResult: false
    })).resolves.toMatchObject({
      session: { pairingCodePending: true }
    });

    const sent = child.send.mock.calls[0]?.[0] as { requestId: string };
    child.emit('message', {
      type: 'pairingCode',
      requestId: sent.requestId,
      providerId: 'whatsmeow',
      code: 'ABCD1234',
      receivedAt: '2026-06-30T00:04:00.000Z',
      expiresAt: '2026-06-30T00:07:00.000Z'
    });
    await flushPromises();

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        pairingCodePending: false,
        pairingCode: { code: 'ABCD1234' }
      }
    });
  });

  it('rejects a pairing code request with the matching linker error without failing the session', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    const request = service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' });
    const rejection = expect(request).rejects.toThrow('pairing API is not ready');
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    const sent = child.send.mock.calls[0]?.[0] as { requestId: string };
    child.emit('message', {
      type: 'pairingCodeError',
      requestId: sent.requestId,
      message: 'WhatsApp pairing API is not ready.'
    });

    await rejection;
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.STARTING,
      lastError: 'WhatsApp pairing API is not ready.'
    });
  });

  it('treats provider readiness as success when it overtakes an in-flight pairing-code request', async () => {
    vi.mocked(fork).mockClear();
    const child = linkerChild();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: '351111111111@c.us',
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us',
      accountIdentityId: 'identity-1'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-a' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      profiles as never,
      db as never
    );

    await service.startSessionLink('session-a', {
      providerId: 'baileys',
      primaryProviderId: 'whatsmeow',
      whatsAppAccountId: 'account-a'
    });
    await expect(service.requestPairingCode('session-a', {
      providerId: 'baileys',
      primaryProviderId: 'whatsmeow',
      whatsAppAccountId: 'account-a',
      phoneNumber: '+351 111 111 111',
      waitForResult: false
    })).resolves.toMatchObject({
      session: { pairingCodePending: true }
    });

    const request = child.send.mock.calls.find(([message]) => (
      (message as { type?: string }).type === 'requestPairingCode'
    ))?.[0] as { requestId: string };
    child.emit('message', {
      type: 'ready',
      providerId: 'baileys',
      botWid: '351111111111@s.whatsapp.net',
      identity: readyIdentityMatch('account-a', 'identity-1', '351111111111@c.us', '351111111111'),
      displayName: profileName
    });
    child.emit('message', {
      type: 'pairingCodeError',
      requestId: request.requestId,
      message: 'WhatsApp page runtime is unavailable.'
    });
    child.emit('exit', 0, null);

    await vi.waitFor(() => {
      expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
        status: WhatsAppProviderLinkStatus.LINKED,
        linkedWid: '351111111111@c.us',
        lastError: null
      });
      expect(db.rows.get('session-a')).toMatchObject({
        state: WhatsAppSessionState.READY,
        lastError: null
      });
      expect(db.rows.get('session-a')?.logs).toContain(
        'baileys became ready before its pairing-code request completed; no pairing code was needed.'
      );
      expect(db.rows.get('session-a')?.logs).toContain(
        'Ignored obsolete pairing-code failure after its request had already completed.'
      );
    });
    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        active: false,
        pairingCodePending: false,
        lastError: null
      }
    });
  });

  it('rejects pending pairing code requests when the linker exits', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    const request = service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' });
    const rejection = expect(request).rejects.toThrow('linker exited before the pairing code request completed');
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    child.emit('exit', 1, null);

    await rejection;
  });

  it('surfaces an early secondary-linker exit and preserves the primary session', async () => {
    vi.mocked(fork).mockClear();
    const child = linkerChild();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: '351111111111@c.us',
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', {
      providerId: 'baileys',
      primaryProviderId: 'whatsmeow',
      whatsAppAccountId: 'account-a'
    });
    child.emit('exit', 1, null);
    await flushPromises();

    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.ERROR,
      lastError: expect.stringContaining('exited before baileys setup completed')
    });
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      lastError: null,
      wid: '351111111111@c.us'
    });
    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        active: false,
        providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'baileys', status: 'error', active: false })
        ])
      }
    });
  });

  it('times out an unacknowledged pairing code request and permits a later request', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    vi.useFakeTimers();
    try {
      const first = service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' });
      const firstRejection = expect(first).rejects.toThrow('Timed out waiting for whatsmeow');
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(45000);
      await firstRejection;

      replyToPairingCodeRequests(child);
      await expect(service.requestPairingCode('session-a', {
        phoneNumber: '+351 912 345 678'
      })).resolves.toMatchObject({
        session: { pairingCode: { code: 'ABCD1234' } }
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects concurrent pairing code requests for the same provider', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    const first = service.requestPairingCode('session-a', { phoneNumber: '+351 912 345 678' });
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    await expect(service.requestPairingCode('session-a', {
      phoneNumber: '+351 912 345 678'
    })).rejects.toThrow('already in progress');

    const sent = child.send.mock.calls[0]?.[0] as { requestId: string };
    child.emit('message', {
      type: 'pairingCode',
      requestId: sent.requestId,
      providerId: 'whatsmeow',
      code: 'ABCD1234',
      receivedAt: '2026-06-30T00:04:00.000Z',
      expiresAt: '2026-06-30T00:07:00.000Z'
    });
    await expect(first).resolves.toMatchObject({
      session: { pairingCode: { code: 'ABCD1234' } }
    });
  });

  it('does not restart a linker when requesting a pairing code for an already linked primary provider', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', { phoneNumber: '+351 111 111 111' })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: 'session-a',
        wid: '351111111111@c.us',
        active: false
      }
    });

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
    expect(db.rows.get('session-a')?.logs).toContain('whatsmeow provider is already linked; skipped pairing-code request.');
  });

  it('starts a linker for a primary provider that still looks linked when its credentials are to be replaced', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    // A number registered anew (moved to WhatsApp Business): its session keeps the WhatsApp ID and its primary link
    // still says LINKED, because no runtime has seen the logout yet.
    const db = linkDbFixture({
      wid: '351111111111@c.us',
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:whatsmeow', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'whatsmeow',
      role: 'primary',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    const pending = service.requestPairingCode('session-a', { whatsAppAccountId: 'account-a', phoneNumber: '+351 111 111 111', resetAuth: true });
    // A refusal before the linker starts would otherwise surface only as a missing send.
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
    expect(vi.mocked(fork)).toHaveBeenCalledWith(expect.any(String), [], expect.objectContaining({
      env: expect.objectContaining({ WA_WHATSMEOW_RESET_AUTH_ON_START: 'true', SESSION_LINKER_PROVIDER_ID: 'whatsmeow' })
    }));
    expect(db.rows.get('session-a')?.logs ?? '').not.toContain('skipped pairing-code request');
    const sent = child.send.mock.calls[0]?.[0] as { requestId: string };
    child.emit('message', {
      type: 'pairingCode',
      requestId: sent.requestId,
      providerId: 'whatsmeow',
      code: 'ABCD1234',
      receivedAt: '2026-06-30T00:04:00.000Z',
      expiresAt: '2026-06-30T00:07:00.000Z'
    });
    await expect(pending).resolves.toMatchObject({ session: { pairingCode: { code: 'ABCD1234' } } });
  });

  it('repairs primary provider link status when pairing is requested for an already linked primary provider', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:whatsmeow', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'whatsmeow',
      role: 'primary',
      status: WhatsAppProviderLinkStatus.ERROR,
      linkedWid: '351111111111@c.us',
      lastError: 'websocket failure after a previous ready'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', {
      whatsAppAccountId: 'account-a',
      phoneNumber: '+351 111 111 111'
    })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: 'session-a',
        wid: '351111111111@c.us',
        active: false
      }
    });

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
    expect(db.providerLinks.get('account-a:whatsmeow')).toMatchObject({
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'whatsmeow',
      role: 'primary',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
  });

  it('uses the selected account phone number for pairing codes and rejects mismatches', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    replyToPairingCodeRequests(child);
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: null,
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351222333444'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { whatsAppAccountId: 'account-a' });
    await expect(service.requestPairingCode('session-a', {
      whatsAppAccountId: 'account-a',
      phoneNumber: '+351 999 000 111'
    })).rejects.toThrow('does not match selected WhatsApp account');
    await expect(service.requestPairingCode('session-a', {
      whatsAppAccountId: 'account-a',
      phoneNumber: '+351 222 333 444'
    })).resolves.toMatchObject({
      session: { whatsAppSessionId: 'session-a', active: true }
    });

    expect(child.send).toHaveBeenCalledTimes(1);
    expect(child.send).toHaveBeenCalledWith({
      type: 'requestPairingCode',
      requestId: expect.any(String),
      providerId: 'whatsmeow',
      phoneNumber: '351222333444',
      showNotification: true,
      intervalMs: 180000
    });
  });

  it('rejects ready identities that do not match the selected account', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: null,
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351222333444',
      accountDisplayName: 'Ops Bot'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-a' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' });
    child.emit('message', {
      type: 'ready',
      botWid: '351999000111@s.whatsapp.net',
      identity: readyIdentityMismatch(
        'account-a',
        '351222333444@c.us',
        '351999000111@c.us'
      )
    });
    await flushPromises();

    expect(child.send).toHaveBeenCalledWith({ type: 'stop' });
    expect(child.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'clearAuth' }));
    expect(profiles.createBotForLinkedSession).not.toHaveBeenCalled();
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.FAILED,
      lastError: expect.stringContaining('does not match selected account')
    });
    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.MISMATCHED,
      linkedWid: '351999000111@c.us',
      lastError: expect.stringContaining('expected 351222333444@c.us')
    });
  });

  it('derives a WhatsApp account from an unbound primary-provider ready identity', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-derived' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { primaryProviderId: 'whatsmeow' });
    child.emit('message', {
      type: 'ready',
      botWid: '351912345678@s.whatsapp.net',
      identity: readyIdentityMatch(null, 'identity-1', '351912345678@c.us', '351912345678'),
      displayName: profileName
    });
    await flushPromises();

    const derivedAccount = [...db.accounts.values()].find((account) => account.wid === '351912345678@c.us');
    expect(derivedAccount).toMatchObject({
      phoneNumber: '351912345678',
      displayName: profileName
    });
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      wid: '351912345678@c.us',
      whatsAppAccountId: derivedAccount?.id
    });
    expect(db.providerLinks.get(`${derivedAccount?.id}:whatsmeow`)).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKED,
      role: 'primary',
      linkedWid: '351912345678@c.us'
    });
    expect(profiles.createBotForLinkedSession).toHaveBeenCalledWith('session-a');
  });

  it('accepts a no-account ready LID when it has the session PN authoritative identity', async () => {
    vi.mocked(fork).mockClear();
    const child = linkerChild();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: '351111111111@c.us' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-alias' }))
    };
    const identityAddresses = identityAddressLookup({
      '351111111111@c.us': 'identity-a',
      '100000000000001@lid': 'identity-a'
    });
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      profiles as never,
      db as never,
      identityAddresses as never
    );

    await service.startSessionLink('session-a');
    child.emit('message', {
      type: 'ready',
      botWid: '100000000000001@lid',
      identity: readyIdentityMatch(null, 'identity-a', '351111111111@c.us', '351111111111')
    });
    await flushPromises();

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      wid: '351111111111@c.us'
    });
    expect(profiles.createBotForLinkedSession).toHaveBeenCalledWith('session-a');
  });

  it.each([
    {
      label: 'different',
      identities: {
        '351111111111@c.us': 'identity-a',
        '100000000000001@lid': 'identity-b'
      }
    },
    {
      label: 'unresolved',
      identities: { '351111111111@c.us': 'identity-a' }
    }
  ])('rejects a $label no-account ready identity', async ({ identities, label }) => {
    vi.mocked(fork).mockClear();
    const child = linkerChild();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: '351111111111@c.us' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'should-not-exist' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      profiles as never,
      db as never,
      identityAddressLookup(identities) as never
    );

    await service.startSessionLink('session-a');
    if (label === 'unresolved') {
      child.emit('message', {
        type: 'error',
        message: 'Authoritative identity resolution failed for 100000000000001@lid.'
      });
    } else {
      child.emit('message', {
        type: 'ready',
        botWid: '100000000000001@lid',
        identity: readyIdentityMatch(null, 'identity-b', '100000000000001@lid', null)
      });
    }
    await flushPromises();

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.FAILED,
      lastError: expect.stringContaining(
        label === 'unresolved' ? 'Authoritative identity resolution failed' : 'Refusing to link'
      )
    });
    expect(profiles.createBotForLinkedSession).not.toHaveBeenCalled();
  });

  it('requires authoritative identity resolution for an exact no-account ready address', async () => {
    vi.mocked(fork).mockClear();
    const child = linkerChild();
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: '351111111111@c.us' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-exact' }))
    };
    const identityAddresses = identityAddressLookup({
      '351111111111@c.us': 'identity-a'
    });
    identityAddresses.findByWid.mockRejectedValue(new Error('identity database unavailable'));
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      profiles as never,
      db as never,
      identityAddresses as never
    );

    await service.startSessionLink('session-a');
    child.emit('message', {
      type: 'ready',
      botWid: '351111111111@c.us',
      identity: readyIdentityMatch(null, 'identity-a', '351111111111@c.us', '351111111111')
    });
    await flushPromises();

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      wid: '351111111111@c.us'
    });
    expect(identityAddresses.resolveStableIdentity).not.toHaveBeenCalled();
  });

  it('stores a provider display name for an existing placeholder-named account on ready', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: null,
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351222333444',
      accountDisplayName: '+351222333444'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351222333444@c.us',
      lastError: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-a' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { providerId: 'whatsmeow', whatsAppAccountId: 'account-a' });
    child.emit('message', {
      type: 'ready',
      botWid: '351222333444@s.whatsapp.net',
      identity: readyIdentityMatch('account-a', 'identity-1', '351222333444@c.us', '351222333444'),
      displayName: profileName
    });
    await flushPromises();

    expect(db.accounts.get('account-a')).toMatchObject({
      identityId: 'identity-1',
      wid: '351222333444@c.us',
      phoneNumber: '351222333444',
      displayName: profileName
    });
    expect(db.providerLinks.get('account-a:whatsmeow')).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351222333444@c.us'
    });
    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.UNLINKED,
      linkedWid: null,
      lastError: null
    });
  });

  it('does not mark a targeted secondary provider linked from a different provider ready event', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      wid: '351222333444@c.us',
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351222333444',
      accountWid: '351222333444@c.us',
      accountDisplayName: '+351222333444'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-a' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' });
    child.emit('message', {
      type: 'ready',
      providerId: 'whatsmeow',
      botWid: '351222333444@s.whatsapp.net',
      identity: readyIdentityMatch('account-a', 'identity-1', '351222333444@c.us', '351222333444'),
      displayName: profileName
    });
    await flushPromises();

    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKING
    });
    expect(db.accounts.get('account-a')).toMatchObject({
      displayName: '+351222333444'
    });
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.STARTING,
      wid: '351222333444@c.us'
    });
    expect(db.rows.get('session-a')?.logs).toContain('Ignored whatsmeow ready event while linking baileys.');
    expect(profiles.createBotForLinkedSession).not.toHaveBeenCalled();

    child.emit('message', {
      type: 'ready',
      providerId: 'baileys',
      botWid: '351222333444@s.whatsapp.net',
      identity: readyIdentityMatch('account-a', 'identity-1', '351222333444@c.us', '351222333444'),
      displayName: profileName
    });
    await flushPromises();

    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351222333444@c.us'
    });
    expect(db.accounts.get('account-a')).toMatchObject({
      displayName: profileName
    });
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      wid: '351222333444@c.us'
    });
    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        active: true,
        activeProviderId: 'baileys',
        providers: expect.arrayContaining([
          expect.objectContaining({
            providerId: 'baileys',
            status: 'linked',
            linked: true,
            active: true
          })
        ])
      }
    });
  });

  it('uses the configured socket primary for external pairing code requests', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    replyToPairingCodeRequests(child);
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', {
      primaryProviderId: 'baileys',
      phoneNumber: '+351 912 345 678'
    })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: 'session-a',
        active: true,
        activeProviderId: 'baileys',
        providers: [
          expect.objectContaining({ providerId: 'baileys', role: 'primary', active: true }),
          expect.objectContaining({ providerId: 'whatsmeow', role: 'feature' })
        ]
      }
    });

    const linkerEnv = vi.mocked(fork).mock.calls.at(-1)?.[2]?.env;
    expect(linkerEnv).toMatchObject({
      SESSION_LINKER_MODE: 'link',
      SESSION_LINKER_PROVIDER_ID: 'baileys'
    });
    expect(linkerEnv).not.toHaveProperty('SESSION_LINKER_EXIT_ON_READY');
    expect(child.send).toHaveBeenCalledWith({
      type: 'requestPairingCode',
      requestId: expect.any(String),
      providerId: 'baileys',
      phoneNumber: '351912345678',
      showNotification: true,
      intervalMs: 180000
    });
  });

  it('passes through future socket provider ids for external pairing code requests', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    replyToPairingCodeRequests(child);
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', {
      primaryProviderId: 'wppconnect',
      phoneNumber: '+351 912 345 678'
    })).resolves.toMatchObject({
      session: {
        activeProviderId: 'wppconnect',
        providers: [
          expect.objectContaining({ providerId: 'wppconnect', role: 'primary', active: true }),
          expect.objectContaining({ providerId: 'whatsmeow', role: 'feature' }),
          expect.objectContaining({ providerId: 'baileys', role: 'feature' })
        ]
      }
    });

    const linkerEnv = vi.mocked(fork).mock.calls.at(-1)?.[2]?.env;
    expect(linkerEnv).toMatchObject({ SESSION_LINKER_PROVIDER_ID: 'wppconnect' });
    expect(linkerEnv).not.toHaveProperty('SESSION_LINKER_EXIT_ON_READY');
    expect(child.send).toHaveBeenCalledWith({
      type: 'requestPairingCode',
      requestId: expect.any(String),
      providerId: 'wppconnect',
      phoneNumber: '351912345678',
      showNotification: true,
      intervalMs: 180000
    });
  });

  it('starts the provider linker automatically before requesting a pairing code', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    replyToPairingCodeRequests(child);
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ whatsAppAccountId: 'account-a' });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', {
      providerId: 'baileys',
      whatsAppAccountId: 'account-a',
      phoneNumber: '+351 912 345 678'
    })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: 'session-a',
        active: true,
        activeProviderId: 'baileys'
      }
    });

    expect(vi.mocked(fork)).toHaveBeenCalledWith(
      expect.any(String),
      [],
      expect.objectContaining({
        env: expect.objectContaining({
          SESSION_LINKER_MODE: 'link',
          SESSION_LINKER_PROVIDER_ID: 'baileys'
        })
      })
    );
    expect(child.send).toHaveBeenCalledWith({
      type: 'requestPairingCode',
      requestId: expect.any(String),
      providerId: 'baileys',
      phoneNumber: '351912345678',
      showNotification: true,
      intervalMs: 180000
    });
    expect(db.rows.get('session-a')?.logs).not.toContain('provider is already linked; skipped pairing-code request');
  });

  it('rejects secondary-provider pairing before a WhatsApp account exists', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.requestPairingCode('session-a', {
      providerId: 'baileys',
      phoneNumber: '+351 912 345 678'
    })).rejects.toThrow('Secondary provider linking requires a WhatsApp account');

    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('creates a generated primary-linking session without requiring a display name', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.linkNewSession({ primaryProviderId: 'baileys' })).resolves.toMatchObject({
      session: {
        whatsAppSessionId: expect.stringMatching(/^wa-link-[0-9a-f]{6}$/),
        displayName: null,
        state: WhatsAppSessionState.STARTING,
        activeProviderId: 'baileys'
      }
    });
  });

  it('reports primary and Baileys provider link state for a stopped account, without the viewer link', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture();
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {} as never, db as never);

    const state = await service.sessionState('session-a') as { session: { providers: Array<{ providerId: string }> } };
    expect(state).toMatchObject({
      session: {
        wid: '351111111111@c.us',
        providers: [
          expect.objectContaining({
            providerId: 'whatsmeow',
            status: 'linked',
            linked: true,
            userWid: '351111111111@c.us'
          }),
          expect.objectContaining({
            providerId: 'baileys',
            status: 'unlinked',
            linked: false,
            effectiveFeatures: expect.arrayContaining(['canSendGroupHistoryBundle', 'addParticipantsWithHistory']),
            coveredByHigherPriorityFeatures: expect.arrayContaining(['leaveGroup', 'setGroupMemberTag']),
            authPath: '/app/data/baileys_auth/sessions/session-a'
          })
        ]
      }
    });
    // WhatsApp Web is the console viewer's own linked device, not a bot provider.
    expect(state.session.providers.map((provider) => provider.providerId)).toEqual(['whatsmeow', 'baileys']);
  });

  it('refuses bot pairing, QR linking and unlinking for the console viewer\'s Web link', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ whatsAppAccountId: 'account-a' });
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    } as never, db as never);
    const viewerOnly = 'WhatsApp Web is linked from the console viewer, not by the bot.';

    await expect(service.startSessionLink('session-a', { providerId: 'web', whatsAppAccountId: 'account-a' }))
      .rejects.toThrow(viewerOnly);
    await expect(service.requestPairingCode('session-a', { providerId: 'web', phoneNumber: '+351 912 345 678' }))
      .rejects.toThrow(viewerOnly);
    await expect(service.unlinkProvider('session-a', { providerId: 'web', confirm: true })).rejects.toThrow(viewerOnly);
    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('keeps a completed secondary-provider setup linked while the bot is stopped', async () => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => [])
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({
            providerId: 'baileys',
            status: 'linked',
            linked: true,
            userWid: '351111111111@c.us'
          })
        ])
      }
    });
  });

  it('verifies a stored provider link when its LID and the session PN have the same authoritative identity', async () => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '100000000000001@lid',
      lastError: null
    });
    const identityAddresses = identityAddressLookup({
      '351111111111@c.us': 'identity-a',
      '100000000000001@lid': 'identity-a'
    });
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      { runningRuntimesForSession: vi.fn(async () => []) } as never,
      db as never,
      identityAddresses as never
    );

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'baileys', status: 'linked', linked: true })
        ])
      }
    });
    expect(identityAddresses.findByWid).toHaveBeenCalledWith('351111111111@c.us');
    expect(identityAddresses.findByWid).toHaveBeenCalledWith('100000000000001@lid');
  });

  it('verifies a ready runtime when its LID and the session PN have the same authoritative identity', async () => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const profiles = runtimeProviderProfiles('baileys', '100000000000001@lid');
    const identityAddresses = identityAddressLookup({
      '351111111111@c.us': 'identity-a',
      '100000000000001@lid': 'identity-a'
    });
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      profiles as never,
      db as never,
      identityAddresses as never
    );

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'baileys', status: 'linked', linked: true })
        ])
      }
    });
  });

  it.each([
    {
      label: 'different',
      identities: {
        '351111111111@c.us': 'identity-a',
        '100000000000001@lid': 'identity-b'
      }
    },
    {
      label: 'unresolved',
      identities: { '351111111111@c.us': 'identity-a' }
    }
  ])('fails closed for a $label stored provider-link identity', async ({ identities }) => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '100000000000001@lid',
      lastError: null
    });
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      { runningRuntimesForSession: vi.fn(async () => []) } as never,
      db as never,
      identityAddressLookup(identities) as never
    );

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'baileys', status: 'unlinked', linked: false })
        ])
      }
    });
  });

  it.each([
    {
      label: 'different',
      identities: {
        '351111111111@c.us': 'identity-a',
        '100000000000001@lid': 'identity-b'
      }
    },
    {
      label: 'unresolved',
      identities: { '351111111111@c.us': 'identity-a' }
    }
  ])('fails closed for a $label ready-runtime identity', async ({ identities }) => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never,
      runtimeProviderProfiles('baileys', '100000000000001@lid') as never,
      db as never,
      identityAddressLookup(identities) as never
    );

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({ providerId: 'baileys', status: 'unlinked', linked: false })
        ])
      }
    });
  });

  it('does not report a historical Baileys link when the running provider is not ready', async () => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => [{
        envFile: '.env.session-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'account-a'
      }]),
      whatsappConnectionStatus: vi.fn(async () => ({
        whatsAppSessionId: 'session-a',
        runtimeStatus: {
          whatsAppSessionId: 'session-a',
          transport: {
            mode: 'hybrid',
            fallbackActive: false,
            components: [{
              providerId: 'baileys',
              role: 'feature',
              ready: false,
              connected: false,
              state: 'starting',
              message: 'Connection Failure'
            }]
          }
        }
      }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: {
        providers: expect.arrayContaining([
          expect.objectContaining({
            providerId: 'baileys',
            status: 'unlinked',
            linked: false,
            canLink: true,
            message: expect.stringContaining('not verified linked in the running bot: Connection Failure')
          })
        ])
      }
    });
  });

  it('does not treat an unregistered Baileys creds file as linked auth', () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: false
    }));

    expect(baileysAuthHasRegisteredCredentials(authPath)).toBe(false);

    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));

    expect(baileysAuthHasRegisteredCredentials(authPath)).toBe(true);
  });

  it("gives an unlinker its account's number, also when the session lost its account", async () => {
    // The whatsmeow store holds every bot's device: without the number the linker cannot pick one (12-06).
    const unlinkerEnv = async (lostAccount: boolean) => {
      vi.mocked(fork).mockClear();
      const child = Object.assign(new EventEmitter(), { send: vi.fn(), exitCode: null, signalCode: null });
      vi.mocked(fork).mockReturnValueOnce(child as never);
      const db = linkDbFixture({ whatsAppAccountId: 'account-a', accountPhoneNumber: '351111111111' });
      if (lostAccount) {
        Object.assign(db.rows.get('session-a')!, { whatsAppAccountId: null, account: null });
        db.providerLinks.set('account-a:baileys', {
          whatsAppAccountId: 'account-a',
          whatsAppSessionId: 'session-a',
          providerId: 'baileys',
          role: 'feature',
          status: WhatsAppProviderLinkStatus.LINKED,
          linkedWid: '351111111111@c.us',
          lastError: null
        });
      }
      const profiles = { runningRuntimesForSession: vi.fn(async () => []), stopBot: vi.fn(async () => undefined) };
      const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);
      await service.unlinkProvider('session-a', { providerId: 'baileys', confirm: true });
      return (vi.mocked(fork).mock.calls[0]?.[2] as { env?: Record<string, string> } | undefined)?.env;
    };
    for (const lostAccount of [false, true]) {
      expect(await unlinkerEnv(lostAccount)).toMatchObject({
        SESSION_LINKER_MODE: 'unlink',
        SESSION_LINKER_PROVIDER_ID: 'baileys',
        WA_PAIRING_PHONE_NUMBER: '351111111111'
      });
    }
  });

  it('unlinks only the requested Baileys provider without clearing the account WID', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.unlinkProvider('session-a', { providerId: 'baileys', confirm: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      providerId: 'baileys',
      unlinkPending: true,
      session: { whatsAppSessionId: 'session-a', state: WhatsAppSessionState.UNLINKING, active: true }
    });
    expect(vi.mocked(fork)).toHaveBeenCalledWith(
      expect.any(String),
      [],
      expect.objectContaining({
        env: expect.objectContaining({
          SESSION_LINKER_MODE: 'unlink',
          SESSION_LINKER_PROVIDER_ID: 'baileys'
        })
      })
    );

    child.emit('message', { type: 'unpaired', providerId: 'baileys', previousWid: 'baileys' });
    await flushPromises();

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      wid: '351111111111@c.us'
    });
  });

  it('preserves a verified provider link when a linker later reports an error', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      createBotForLinkedSession: vi.fn(async () => ({ runtimeBindingId: 'binding-a' }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a', { providerId: 'baileys', whatsAppAccountId: 'account-a' });
    child.emit('message', {
      type: 'ready',
      botWid: '351111111111@s.whatsapp.net',
      identity: readyIdentityMatch('account-a', 'identity-1', '351111111111@c.us', '351111111111')
    });
    await flushPromises();
    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });

    child.emit('message', { type: 'error', message: 'late websocket failure' });
    await flushPromises();

    expect(db.providerLinks.get('account-a:baileys')).toMatchObject({
      status: WhatsAppProviderLinkStatus.LINKED,
      linkedWid: '351111111111@c.us',
      lastError: null
    });
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.READY,
      lastError: null
    });
    expect(db.rows.get('session-a')?.logs).toContain(
      'baileys secondary-provider linker failed without changing the primary session: late websocket failure'
    );
    expect(db.rows.get('session-a')?.logs).toContain('Preserved linked baileys provider status after linker failure');
  });

  it('stores provider metadata from linker pairing code messages', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    child.emit('message', {
      type: 'pairingCode',
      providerId: 'baileys',
      code: 'ABCD1234',
      receivedAt: '2026-06-30T00:04:00.000Z',
      expiresAt: '2026-06-30T00:07:00.000Z'
    });
    await flushPromises();

    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.PAIRING_CODE_WAITING,
      pairingCodeJson: {
        providerId: 'baileys',
        code: 'ABCD1234',
        receivedAt: '2026-06-30T00:04:00.000Z',
        expiresAt: '2026-06-30T00:07:00.000Z'
      }
    });
  });

  it('contains linker exit cleanup when the session row is already gone', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await service.startSessionLink('session-a');
      db.whatsAppSession.update.mockRejectedValueOnce(missingWhatsAppSessionUpdateError());

      child.emit('exit', 1, null);
      await flushPromises();

      expect(consoleError).not.toHaveBeenCalled();
      expect(db.whatsAppSession.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'session-a' },
        data: expect.objectContaining({ state: WhatsAppSessionState.FAILED })
      }));
    } finally {
      consoleError.mockRestore();
    }
  });

  it('requires explicit runtime stop confirmation before forgetting a running session', async () => {
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => [{ envFile: '.env.session-a', runtimeBindingId: 'binding-a', whatsAppAccountId: 'profile-a' }]),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 0, deletedEnvFiles: [] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetSession('session-a', { confirm: true })).rejects.toThrow('Confirm runtime stop before forgetting');

    expect(profiles.stopBot).not.toHaveBeenCalled();
  });

  it('stops running session runtimes before starting linked session forget', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn()
        .mockResolvedValueOnce([{ envFile: '.env.session-a', runtimeBindingId: 'binding-a', whatsAppAccountId: 'profile-a' }])
        .mockResolvedValueOnce([]),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 0, deletedEnvFiles: [] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetSession('session-a', { confirm: true, stopRunningRuntime: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      deletePending: true,
      session: { whatsAppSessionId: 'session-a', wid: '351111111111@c.us', state: WhatsAppSessionState.UNLINKING, active: true }
    });

    expect(profiles.stopBot).toHaveBeenCalledWith('.env.session-a');
    expect(profiles.deleteSessionBindings).not.toHaveBeenCalled();
    expect(vi.mocked(fork)).toHaveBeenCalled();
  });

  it('unlinks a linked session without deleting bot bindings', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 1, deletedEnvFiles: ['.env.session-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.unlinkSession('session-a', { confirm: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      unlinkPending: true,
      session: { whatsAppSessionId: 'session-a', state: WhatsAppSessionState.UNLINKING, active: true }
    });
    child.emit('message', { type: 'unpaired', previousWid: '351111111111@c.us' });
    await flushPromises();

    expect(profiles.deleteSessionBindings).not.toHaveBeenCalled();
    expect(db.whatsAppSession.delete).not.toHaveBeenCalled();
    expect(db.rows.get('session-a')).toMatchObject({
      state: WhatsAppSessionState.UNLINKED,
      wid: null
    });
  });

  it('deletes a linked session when unlink finds no linked local auth', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture();
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 1, deletedEnvFiles: ['.env.session-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetSession('session-a', { confirm: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      deletePending: true
    });
    child.emit('message', { type: 'error', message: 'No linked WhatsApp session was available to unlink.' });
    await flushPromises();

    expect(profiles.deleteSessionBindings).toHaveBeenCalledWith('session-a');
    expect(db.whatsAppSession.delete).toHaveBeenCalledWith({ where: { id: 'session-a' } });
    expect(db.rows.has('session-a')).toBe(false);
  });

  it('deletes an already unlinked session immediately', async () => {
    vi.mocked(fork).mockClear();
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 2, deletedEnvFiles: ['.env.session-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await expect(service.forgetSession('session-a', { confirm: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      deleted: true,
      deletedBindings: 2,
      deletedEnvFiles: ['.env.session-a']
    });

    expect(profiles.deleteSessionBindings).toHaveBeenCalledWith('session-a');
    expect(db.whatsAppSession.delete).toHaveBeenCalledWith({ where: { id: 'session-a' } });
    expect(vi.mocked(fork)).not.toHaveBeenCalled();
  });

  it('stops an active linker before forgetting an unbound session', async () => {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = 0;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null });
    const profiles = {
      runningRuntimeForSession: vi.fn(async () => null),
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined),
      deleteSessionBindings: vi.fn(async () => ({ whatsAppSessionId: 'session-a', deletedBindings: 1, deletedEnvFiles: ['.env.session-a'] }))
    };
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, profiles as never, db as never);

    await service.startSessionLink('session-a');
    await expect(service.forgetSession('session-a', { confirm: true })).resolves.toMatchObject({
      sessionId: 'session-a',
      deleted: true,
      deletedBindings: 1,
      deletedEnvFiles: ['.env.session-a']
    });

    expect(child.send).toHaveBeenCalledWith({ type: 'stop' });
    expect(db.whatsAppSession.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'session-a' },
      data: expect.objectContaining({ state: WhatsAppSessionState.DISCONNECTED })
    }));
    expect(db.whatsAppSession.delete).toHaveBeenCalledWith({ where: { id: 'session-a' } });
  });

  it('attempts linked provider logout before deleting a WhatsApp account, leaving the viewer link to the viewer', async () => {
    const db = linkDbFixture({
      whatsAppAccountId: 'account-a',
      accountPhoneNumber: '351111111111',
      accountWid: '351111111111@c.us'
    });
    db.providerLinks.set('account-a:whatsmeow', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'whatsmeow',
      role: 'primary',
      status: WhatsAppProviderLinkStatus.LINKED
    });
    db.providerLinks.set('account-a:baileys', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'baileys',
      role: 'feature',
      status: WhatsAppProviderLinkStatus.LINKED
    });
    db.providerLinks.set('account-a:web', {
      whatsAppAccountId: 'account-a',
      whatsAppSessionId: 'session-a',
      providerId: 'web',
      role: 'operator-console-browser',
      status: WhatsAppProviderLinkStatus.LINKED
    });
    const service = new OperatorConsoleWhatsAppLinkService({ repoRoot: process.cwd() } as never, {} as never, db as never);
    const unlinkProvider = vi.spyOn(service, 'unlinkProvider').mockResolvedValue({});

    await expect(service.unlinkAccountProvidersForDeletion('account-a', {
      stopRunningRuntime: true
    })).resolves.toMatchObject({
      attempted: [
        { sessionId: 'session-a', providerId: 'baileys' },
        { sessionId: 'session-a', providerId: 'whatsmeow' }
      ],
      skipped: [],
      failed: []
    });

    expect(unlinkProvider).toHaveBeenCalledTimes(2);
    expect(unlinkProvider).toHaveBeenNthCalledWith(1, 'session-a', {
      providerId: 'baileys',
      primaryProviderId: 'whatsmeow',
      confirm: true,
      stopRunningRuntime: true
    });
    expect(unlinkProvider).toHaveBeenNthCalledWith(2, 'session-a', {
      providerId: 'whatsmeow',
      primaryProviderId: 'whatsmeow',
      confirm: true,
      stopRunningRuntime: true
    });
  });
});

describe('OperatorConsoleWhatsAppLinkService with a primary device', () => {
  async function linkingWithPrimaryDevice(primaryDevice: { linkCode: ReturnType<typeof vi.fn> } | null) {
    vi.mocked(fork).mockClear();
    const child = new EventEmitter() as EventEmitter & {
      send: ReturnType<typeof vi.fn>;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    };
    child.send = vi.fn();
    child.exitCode = null;
    child.signalCode = null;
    vi.mocked(fork).mockReturnValueOnce(child as never);
    const db = linkDbFixture({ wid: null, whatsAppAccountId: 'account-a', accountPhoneNumber: '+351912345678' });
    const profiles = {
      runningRuntimesForSession: vi.fn(async () => []),
      stopBot: vi.fn(async () => undefined)
    };
    const service = new OperatorConsoleWhatsAppLinkService(
      { repoRoot: process.cwd() } as never, profiles as never, db as never, undefined, primaryDevice as never
    );
    await service.startSessionLink('session-a', { providerId: 'baileys', primaryProviderId: 'whatsmeow', whatsAppAccountId: 'account-a' });
    child.emit('message', {
      type: 'pairingCode',
      providerId: 'baileys',
      code: 'ABCD1234',
      receivedAt: '2026-12-05T00:04:00.000Z',
      expiresAt: '2026-12-05T00:07:00.000Z'
    });
    return { db, service };
  }

  it('hands a provider pairing code to the primary device for the account number', async () => {
    const linkCode = vi.fn(async () => ({ result: 'entered' as const, linkedDevices: 3 }));
    const { db, service } = await linkingWithPrimaryDevice({ linkCode });

    await vi.waitFor(() => expect(db.rows.get('session-a')?.logs).toContain('The primary device entered the baileys pairing code'));
    expect(linkCode).toHaveBeenCalledExactlyOnceWith('351912345678', 'ABCD1234');
    // The code stays visible, so a person can still enter it.
    await expect(service.sessionState('session-a')).resolves.toMatchObject({
      session: { state: WhatsAppSessionState.PAIRING_CODE_WAITING, pairingCode: { code: 'ABCD1234' } }
    });
  });

  it('logs a refusal and leaves the code for a person', async () => {
    const linkCode = vi.fn(async () => ({ result: 'refused' as const, reason: 'not-held' as const, message: 'No slot on the primary device holds this number.' }));
    const { db } = await linkingWithPrimaryDevice({ linkCode });

    await vi.waitFor(() => expect(db.rows.get('session-a')?.logs).toContain('did not enter the baileys pairing code (it does not hold this account)'));
    expect(db.rows.get('session-a')?.logs).not.toContain('351912345678');
  });

  it('logs an unreachable primary device without failing the link', async () => {
    const linkCode = vi.fn(async () => { throw new Error('The primary-device sidecar is not reachable: ENOENT.'); });
    const { db } = await linkingWithPrimaryDevice({ linkCode });

    await vi.waitFor(() => expect(db.rows.get('session-a')?.logs).toContain('could not enter the baileys pairing code'));
    expect(db.rows.get('session-a')?.state).toBe(WhatsAppSessionState.PAIRING_CODE_WAITING);
  });

  it('does nothing extra without a primary device', async () => {
    const { db } = await linkingWithPrimaryDevice(null);

    await flushPromises();
    expect(db.rows.get('session-a')?.logs).not.toContain('primary device');
  });
});

function identityAddressLookup(identities: Record<string, string>) {
  const resolveStableIdentity = vi.fn(async (wid: string, providerId = 'whatsmeow') => {
    const id = identities[wid];
    if (!id) {
      throw new Error(`Authoritative identity is unavailable for ${wid}.`);
    }
    const aliases = Object.entries(identities)
      .filter(([, identityId]) => identityId === id)
      .map(([alias]) => alias);
    const phoneWid = aliases.find((alias) => alias.endsWith('@c.us'));
    const lidWid = aliases.find((alias) => alias.endsWith('@lid'));
    const deliveryChatId = providerId === 'web'
      ? phoneWid ?? lidWid ?? wid
      : lidWid ?? phoneWid ?? wid;
    return identityAddressResolution(wid, aliases, deliveryChatId, undefined, id);
  });
  return {
    findByWid: vi.fn(async (wid: string) => {
      const id = identities[wid];
      return id ? { id } : null;
    }),
    matchConfiguredAccount: vi.fn(async () => {
      throw new Error('Configured-account matching was not expected in this test.');
    }),
    resolveStableIdentity,
    resolveStableIdentityReference: vi.fn(async (reference: string, providerId = 'whatsmeow') => {
      const digits = reference.replace(/\D/g, '');
      return resolveStableIdentity(reference.includes('@') ? reference : `${digits}@c.us`, providerId);
    })
  };
}

function runtimeProviderProfiles(providerId: string, userWid: string) {
  return {
    runningRuntimesForSession: vi.fn(async () => [{
      envFile: '.env.session-a',
      runtimeBindingId: 'binding-a',
      whatsAppAccountId: 'account-a'
    }]),
    whatsappConnectionStatus: vi.fn(async () => ({
      whatsAppSessionId: 'session-a',
      runtimeStatus: {
        whatsAppSessionId: 'session-a',
        transport: {
          mode: 'hybrid',
          fallbackActive: false,
          components: [{
            providerId,
            role: 'feature',
            ready: true,
            connected: true,
            state: 'ready',
            userWid
          }]
        }
      }
    }))
  };
}

function linkerChild() {
  const child = new EventEmitter() as EventEmitter & {
    send: ReturnType<typeof vi.fn>;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };
  child.send = vi.fn();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

function readyIdentityMatch(
  accountId: string | null,
  identityId: string,
  accountWid: string,
  phoneNumber: string | null
) {
  return {
    accountId,
    match: {
      ok: true as const,
      identityId,
      accountWid,
      phoneNumber
    }
  };
}

function readyIdentityMismatch(accountId: string, expected: string, actual: string) {
  return {
    accountId,
    match: {
      ok: false as const,
      expected,
      actual
    }
  };
}

function linkDbFixture(options: {
  wid?: string | null;
  localAuthPath?: string | undefined;
  whatsAppAccountId?: string | undefined;
  accountPhoneNumber?: string | undefined;
  accountWid?: string | null | undefined;
  accountDisplayName?: string | null | undefined;
  accountIdentityId?: string | null | undefined;
} = {}) {
  const accounts = new Map<string, ReturnType<typeof accountRow>>();
  if (options.whatsAppAccountId) {
    accounts.set(options.whatsAppAccountId, accountRow({
      id: options.whatsAppAccountId,
      displayName: options.accountDisplayName,
      wid: options.accountWid,
      phoneNumber: options.accountPhoneNumber,
      identityId: options.accountIdentityId
    }));
  }
  const providerLinks = new Map<string, Record<string, unknown>>();
  const rows = new Map([
    ['session-a', sessionRow({
      id: 'session-a',
      displayName: 'Session A',
      wid: options.wid === undefined ? '351111111111@c.us' : options.wid,
      localAuthPath: options.localAuthPath,
      whatsAppAccountId: options.whatsAppAccountId,
      account: options.whatsAppAccountId ? accounts.get(options.whatsAppAccountId) : null
    })]
  ]);
  const whatsAppSession = {
    findMany: vi.fn(async ({ where }: { where?: { state?: { in?: WhatsAppSessionState[] } } } = {}) =>
      [...rows.values()]
        .filter((row) => !where?.state?.in || where.state.in.includes(row.state))
        .map((row) => ({ id: row.id, wid: row.wid }))),
    findUnique: vi.fn(async ({ where, include }: { where: { id: string }; include?: { providerLinks?: unknown } }) => {
      const row = rows.get(where.id);
      if (!row) {
        return null;
      }
      if (!include?.providerLinks) {
        return row;
      }
      return {
        ...row,
        providerLinks: [...providerLinks.values()]
          .filter((link) => link.whatsAppSessionId === row.id)
      };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<ReturnType<typeof sessionRow>> }) => {
      const row = rows.get(where.id);
      if (!row) throw new Error(`Missing session ${where.id}`);
      Object.assign(row, data, { updatedAt: new Date('2026-06-30T00:03:00Z') });
      const accountData = data as { account?: { connect?: { id: string }; disconnect?: true } };
      if (accountData.account?.connect?.id) {
        row.whatsAppAccountId = accountData.account.connect.id;
        row.account = accounts.get(accountData.account.connect.id) ?? null;
      } else if (accountData.account?.disconnect) {
        row.whatsAppAccountId = null;
        row.account = null;
      } else if (typeof data.whatsAppAccountId === 'string') {
        row.whatsAppAccountId = data.whatsAppAccountId;
        row.account = accounts.get(data.whatsAppAccountId) ?? null;
      }
      return row;
    }),
    create: vi.fn(async ({ data }: { data: Partial<ReturnType<typeof sessionRow>> & { id: string } }) => {
      const row = sessionRow({
        id: data.id,
        displayName: data.displayName,
        wid: data.wid,
        state: data.state,
        localAuthPath: data.localAuthPath,
        whatsAppAccountId: data.whatsAppAccountId ?? undefined,
        account: data.whatsAppAccountId ? accounts.get(data.whatsAppAccountId) : null
      });
      rows.set(row.id, row);
      return row;
    }),
    delete: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = rows.get(where.id);
      if (!row) throw new Error(`Missing session ${where.id}`);
      rows.delete(where.id);
      return row;
    })
  };
  const whatsAppAccount = {
    findUnique: vi.fn(async ({ where, include }: {
      where: { id?: string; identityId?: string; wid?: string; phoneNumber?: string };
      include?: { sessions?: unknown; providerLinks?: unknown };
    }) => {
      const account = where.id
        ? accounts.get(where.id) ?? null
        : where.identityId
          ? [...accounts.values()].find((row) => row.identityId === where.identityId) ?? null
        : where.wid
          ? [...accounts.values()].find((row) => row.wid === where.wid) ?? null
          : where.phoneNumber
            ? [...accounts.values()].find((row) => row.phoneNumber === where.phoneNumber) ?? null
            : null;
      if (!account || !include) {
        return account;
      }
      return {
        ...account,
        ...(include.sessions ? {
          sessions: [...rows.values()]
            .filter((row) => row.whatsAppAccountId === account.id)
            .map((row) => ({ id: row.id, wid: row.wid, localAuthPath: row.localAuthPath }))
        } : {}),
        ...(include.providerLinks ? {
          providerLinks: [...providerLinks.values()]
            .filter((link) => link.whatsAppAccountId === account.id)
        } : {})
      };
    }),
    findFirst: vi.fn(async ({ where }: { where?: { OR?: Array<{ wid?: string; phoneNumber?: string }> } } = {}) => {
      const clauses = where?.OR ?? [];
      return [...accounts.values()].find((account) =>
        clauses.some((clause) =>
          (clause.wid && account.wid === clause.wid) ||
          (clause.phoneNumber && account.phoneNumber === clause.phoneNumber)
        )
      ) ?? null;
    }),
    create: vi.fn(async ({ data }: { data: Partial<ReturnType<typeof accountRow>> }) => {
      const id = data.id ?? `account-${accounts.size + 1}`;
      const row = accountRow({
        id,
        identityId: data.identityId,
        displayName: data.displayName,
        wid: data.wid,
        phoneNumber: data.phoneNumber
      });
      accounts.set(id, row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: {
      where: { id: string };
      data: Partial<ReturnType<typeof accountRow>> & { identity?: { connect?: { id: string } } };
    }) => {
      const row = accounts.get(where.id);
      if (!row) throw new Error(`Missing account ${where.id}`);
      Object.assign(row, data);
      if (data.identity?.connect?.id) {
        row.identityId = data.identity.connect.id;
      }
      return row;
    }),
    upsert: vi.fn(async ({ where, create, update }: {
      where: { id?: string; identityId?: string; wid?: string; phoneNumber?: string };
      create: Partial<ReturnType<typeof accountRow>>;
      update: Partial<ReturnType<typeof accountRow>>;
    }) => {
      const existing = where.id
        ? accounts.get(where.id)
        : where.identityId
          ? [...accounts.values()].find((account) => account.identityId === where.identityId)
          : where.wid
            ? [...accounts.values()].find((account) => account.wid === where.wid)
            : where.phoneNumber
              ? [...accounts.values()].find((account) => account.phoneNumber === where.phoneNumber)
              : null;
      if (existing) {
        Object.assign(existing, update);
        return existing;
      }
      const id = create.id ?? `account-${accounts.size + 1}`;
      const row = accountRow({
        id,
        displayName: create.displayName,
        wid: create.wid,
        phoneNumber: create.phoneNumber,
        identityId: create.identityId
      });
      accounts.set(id, row);
      return row;
    })
  };
  const whatsAppProviderLink = {
    findMany: vi.fn(async ({ where }: {
      where?: { status?: WhatsAppProviderLinkStatus };
    } = {}) => [...providerLinks.values()].filter((link) => (
      !where?.status || link.status === where.status
    ))),
    findUnique: vi.fn(async ({ where }: {
      where: { whatsAppAccountId_providerId: { whatsAppAccountId: string; providerId: string } };
    }) => providerLinks.get(`${where.whatsAppAccountId_providerId.whatsAppAccountId}:${where.whatsAppAccountId_providerId.providerId}`) ?? null),
    update: vi.fn(async ({ where, data }: {
      where: { whatsAppAccountId_providerId: { whatsAppAccountId: string; providerId: string } };
      data: Record<string, unknown>;
    }) => {
      const key = `${where.whatsAppAccountId_providerId.whatsAppAccountId}:${where.whatsAppAccountId_providerId.providerId}`;
      const existing = providerLinks.get(key);
      if (!existing) throw new Error(`Missing provider link ${key}`);
      Object.assign(existing, data);
      return existing;
    }),
    upsert: vi.fn(async ({ where, create, update }: {
      where: { whatsAppAccountId_providerId: { whatsAppAccountId: string; providerId: string } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      const key = `${where.whatsAppAccountId_providerId.whatsAppAccountId}:${where.whatsAppAccountId_providerId.providerId}`;
      const existing = providerLinks.get(key);
      const next = existing ? { ...existing, ...update } : { ...create };
      providerLinks.set(key, next);
      return next;
    }),
    updateMany: vi.fn(async ({ where, data }: {
      where: {
        whatsAppAccountId?: string;
        providerId?: { not?: string };
        status?: WhatsAppProviderLinkStatus | { not?: WhatsAppProviderLinkStatus };
        role?: string;
      };
      data: Record<string, unknown>;
    }) => {
      let count = 0;
      for (const link of providerLinks.values()) {
        if (where.whatsAppAccountId && link.whatsAppAccountId !== where.whatsAppAccountId) {
          continue;
        }
        if (where.providerId?.not && link.providerId === where.providerId.not) {
          continue;
        }
        if (typeof where.status === 'string' && link.status !== where.status) {
          continue;
        }
        if (typeof where.status === 'object' && where.status?.not && link.status === where.status.not) {
          continue;
        }
        if (where.role && link.role !== where.role) {
          continue;
        }
        Object.assign(link, data);
        count += 1;
      }
      return { count };
    })
  };
  const identities: Array<{
    id: string;
    wid: string;
    displayName: string | null;
    firstSeenAt: Date;
    lastSeenAt: Date;
  }> = [];
  const identityAliases: Array<{
    id: string;
    identityId: string;
    wid: string;
    kind: string | null;
    source: string | null;
    firstSeenAt: Date;
    lastSeenAt: Date;
  }> = [];
  const waIdentity = {
    findUnique: vi.fn(async ({ where, include }: {
      where: { id?: string; wid?: string };
      include?: { aliases?: unknown };
    }) => {
      const row = identities.find((candidate) => where.id
        ? candidate.id === where.id
        : candidate.wid === where.wid);
      return row && include?.aliases
        ? { ...row, aliases: identityAliases.filter((alias) => alias.identityId === row.id) }
        : row ?? null;
    }),
    create: vi.fn(async ({ data }: { data: { wid: string; displayName?: string | null; firstSeenAt: Date; lastSeenAt: Date } }) => {
      const row = {
        id: `identity-${identities.length + 1}`,
        wid: data.wid,
        displayName: data.displayName ?? null,
        firstSeenAt: data.firstSeenAt,
        lastSeenAt: data.lastSeenAt
      };
      identities.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = identities.find((candidate) => candidate.id === where.id);
      if (!row) throw new Error(`Missing identity ${where.id}`);
      Object.assign(row, data);
      return row;
    })
  };
  const waIdentityAlias = {
    findUnique: vi.fn(async ({ where }: { where: { wid: string } }) =>
      identityAliases.find((alias) => alias.wid === where.wid) ?? null
    ),
    create: vi.fn(async ({ data }: { data: Omit<(typeof identityAliases)[number], 'id'> }) => {
      const row = { id: `alias-${identityAliases.length + 1}`, ...data };
      identityAliases.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = identityAliases.find((alias) => alias.id === where.id);
      if (!row) throw new Error(`Missing identity alias ${where.id}`);
      Object.assign(row, data);
      return row;
    })
  };
  const db = {
    rows,
    accounts,
    providerLinks,
    whatsAppSession,
    whatsAppAccount,
    whatsAppProviderLink,
    waIdentity,
    waIdentityAlias,
    $executeRaw: vi.fn(async () => 1)
  };
  return Object.assign(db, {
    $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
  });
}

function sessionRow(input: {
  id: string;
  displayName?: string | null | undefined;
  wid?: string | null | undefined;
  state?: WhatsAppSessionState | undefined;
  localAuthPath?: string | undefined;
  whatsAppAccountId?: string | undefined;
  account?: ReturnType<typeof accountRow> | null | undefined;
}) {
  return {
    id: input.id,
    displayName: input.displayName ?? null,
    wid: input.wid ?? null,
    whatsAppAccountId: input.whatsAppAccountId ?? null,
    account: input.account ?? null,
    authStrategy: 'local',
    localAuthPath: input.localAuthPath ?? `/app/data/wwebjs_auth/sessions/${input.id}`,
    state: input.state ?? WhatsAppSessionState.READY,
    qrCodeJson: null,
    pairingCodeJson: null,
    lastQrAt: null,
    readyAt: null,
    disconnectedAt: null,
    lastError: null,
    logs: '',
    createdAt: new Date('2026-06-30T00:00:00Z'),
    updatedAt: new Date('2026-06-30T00:01:00Z')
  };
}

function accountRow(input: {
  id: string;
  identityId?: string | null | undefined;
  displayName?: string | null | undefined;
  wid?: string | null | undefined;
  phoneNumber?: string | null | undefined;
}) {
  return {
    id: input.id,
    identityId: input.identityId ?? null,
    displayName: input.displayName ?? null,
    wid: input.wid ?? null,
    phoneNumber: input.phoneNumber ?? null
  };
}

function replyToPairingCodeRequests(
  child: EventEmitter & { send: ReturnType<typeof vi.fn> },
  code = 'ABCD1234'
): void {
  child.send.mockImplementation((value: unknown) => {
    const message = value as {
      type?: string;
      requestId?: string;
      providerId?: string;
    };
    if (message?.type === 'requestPairingCode' && message.requestId) {
      queueMicrotask(() => {
        child.emit('message', {
          type: 'pairingCode',
          requestId: message.requestId,
          ...(message.providerId ? { providerId: message.providerId } : {}),
          code,
          receivedAt: '2026-06-30T00:04:00.000Z',
          expiresAt: '2026-06-30T00:07:00.000Z'
        });
      });
    }
    return true;
  });
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function missingWhatsAppSessionUpdateError(): Error & {
  code: string;
  meta: { modelName: string; cause: string };
} {
  return Object.assign(new Error('No record was found for an update.'), {
    code: 'P2025',
    meta: {
      modelName: 'WhatsAppSession',
      cause: 'No record was found for an update.'
    }
  });
}
