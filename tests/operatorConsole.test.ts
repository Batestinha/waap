import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertAllowedBind, loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { OperatorConsoleProfileService } from '../src/platform/operatorConsole/profileService';
import { setOperatorConsoleBootServiceEnabled } from '../src/platform/operatorConsole/bootService';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import { loadProfileSettings, normalizeCreateProfileInput } from '../src/platform/operatorConsole/envFile';
import { AccountManager } from '../src/platform/governance/accounts/accountManager';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import { OwnerManager } from '../src/platform/governance/owners/ownerManager';

const tempDirs: string[] = [];

describe('operator console', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to loopback and allows private-interface binds with always-on auth', () => {
    expect(() => assertAllowedBind({ host: '127.0.0.1' })).not.toThrow();
    expect(() => assertAllowedBind({ host: '192.168.10.20' })).not.toThrow();
  });

  it('refuses broad remote binds unless explicitly allowed', () => {
    vi.stubEnv('OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'false');
    expect(() => assertAllowedBind({ host: '0.0.0.0' })).toThrow('all interfaces');

    vi.stubEnv('OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'true');
    expect(() => assertAllowedBind({ host: '0.0.0.0' })).not.toThrow();
  });

  it('requires a configured admin token for non-loopback binds', () => {
    const repoRoot = makeTempDir();

    expect(() =>
      loadOperatorConsoleConfig({
        repoRoot,
        env: {
          OPERATOR_CONSOLE_HOST: '192.168.10.20'
        } as NodeJS.ProcessEnv
      })
    ).toThrow('OPERATOR_CONSOLE_ADMIN_TOKEN is required when binding operator console outside loopback');
  });

  it('includes a launcher token without exposing the configured admin token', () => {
    const config = loadOperatorConsoleConfig({
      repoRoot: makeTempDir(),
      env: {
        OPERATOR_CONSOLE_HOST: '127.0.0.1',
        OPERATOR_CONSOLE_ADMIN_TOKEN: 'configured-secret'
      } as NodeJS.ProcessEnv
    });
    const auth = new OperatorConsoleAuth(config);
    const url = new URL(auth.loginUrl());
    const token = url.searchParams.get('token');

    expect(url.pathname).toBe('/login.html');
    expect(token).toBeTruthy();
    expect(token).not.toBe('configured-secret');
    expect(() => auth.createSession(token ?? '')).not.toThrow();
    expect(() => auth.createSession('configured-secret')).not.toThrow();
  });

  it('builds a manifest from registered modules', () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const manifest = registry.manifest(config);

    expect(manifest.remote.mode).toBe('private');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).toEqual([
      'overview',
      'operator-console-settings',
      'platform-remote-access',
      'platform-language',
      'chat-archive',
      'secret-resolution',
      'app-bootstrap',
      'database-settings',
      'wa-accounts-bot-profiles',
      'groups-scopes',
      'access-permissions',
      'plugin-catalog',
      'plugin-management'
    ]);
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toEqual(expect.arrayContaining([
      'container-runtime',
      'runtime-bridge',
      'runtime-policy',
      'audit-ops',
      'command-parity',
      'advanced-catalog',
      'language'
    ]));
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('platform-settings');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'plugin-catalog')).toMatchObject({
      title: 'WABS',
      apiPath: '/api/v1/plugin-store',
      navGroup: { label: 'Plugins' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'plugin-management')).toMatchObject({
      title: 'Downloaded Plugins',
      navGroup: { label: 'Plugins' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'operator-console-settings')).toMatchObject({
      title: 'Operator Console Settings',
      apiPath: '/api/v1/operator-console/controls',
      renderer: 'platformSettings',
      navGroup: { label: 'Platform Settings' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'platform-remote-access')).toMatchObject({
      title: 'Remote Access',
      navParentId: 'operator-console-settings',
      navGroup: { label: 'Platform Settings' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).filter((page) => page.navGroup?.label === 'Platform Settings').map((page) => page.title)).toEqual([
      'Operator Console Settings',
      'Remote Access',
      'Language',
      'Chat Archive',
      'Secret Resolution',
      'App Bootstrap',
      'Database Settings'
    ]);
    expect(manifest.modules.find((module) => module.id === 'platform-settings')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'chatArchive.replay', runtime: 'bot', dangerous: true })
    ]));
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'wa-accounts-bot-profiles')).toMatchObject({
      title: 'WA Accounts & Bot Profiles',
      apiPath: '/api/v1/profiles',
      renderer: 'waAccountsBotProfiles',
      navGroup: { label: 'Bot Settings' }
    });
    expect(manifest.modules.find((module) => module.id === 'wa-accounts-bot-profiles')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'whatsapp.pairing.request' }),
      expect.objectContaining({ id: 'whatsapp.session.unpair', dangerous: true })
    ]));
    expect(manifest.modules.find((module) => module.id === 'access-permissions')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'subowner.list' }),
      expect.objectContaining({ id: 'subowner.grant', dangerous: true }),
      expect.objectContaining({ id: 'subowner.revoke', dangerous: true }),
      expect.objectContaining({ id: 'subowner.audit' }),
      expect.objectContaining({ id: 'account.list' }),
      expect.objectContaining({ id: 'account.refreshKnownAccounts', runtime: 'bot' }),
      expect.objectContaining({ id: 'account.setKnownType', dangerous: true }),
      expect.objectContaining({ id: 'account.setAccessPlane', dangerous: true }),
      expect.objectContaining({ id: 'account.setScopedRole', dangerous: true })
    ]));
    const accessActionIds = (manifest.modules.find((module) => module.id === 'access-permissions')?.actions ?? []).map((action) => action.id);
    expect(accessActionIds).not.toContain('owner.list');
    expect(accessActionIds).not.toContain('owner.accept');
    expect(accessActionIds).not.toContain('owner.revoke');
    expect(manifest.modules.find((module) => module.id === 'platform-settings')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'language.install' }),
      expect.objectContaining({ id: 'language.set' }),
      expect.objectContaining({ id: 'language.generate' })
    ]));
    const groupActions = manifest.modules.find((module) => module.id === 'groups-scopes')?.actions ?? [];
    expect(groupActions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'group.restore',
        commands: ['/gm restore'],
        status: 'implemented'
      }),
      expect.objectContaining({
        id: 'group.discover',
        commands: ['/gm discover'],
        status: 'implemented'
      }),
      expect.objectContaining({
        id: 'plugin.enable',
        commands: ['/plugin enable'],
        status: 'implemented'
      }),
      expect.objectContaining({
        id: 'permission.grant',
        commands: ['/pm grant'],
        status: 'implemented'
      })
    ]));
  });

  it('serves the operator-console manifest without an authenticated session', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never)
    });

    const response = await server.inject({ method: 'GET', url: '/api/v1/operator-console/manifest' });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      product: { name: 'WA Bot Operator Console' },
      modules: expect.arrayContaining([
        expect.objectContaining({ id: 'wa-accounts-bot-profiles' })
      ])
    });
    expect(response.json().modules.map((module: { id: string }) => module.id)).not.toContain('container-runtime');
  });

  it('serves a standalone login page outside the console shell', async () => {
    const repoRoot = path.resolve('.');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const loginResponse = await server.inject({ method: 'GET', url: '/login.html' });
    const shellResponse = await server.inject({ method: 'GET', url: '/' });
    await server.close();

    expect(loginResponse.statusCode).toBe(200);
    expect(loginResponse.body).toContain('id="loginForm"');
    expect(loginResponse.body).toContain('/login.js');
    expect(shellResponse.statusCode).toBe(200);
    expect(shellResponse.body).not.toContain('id="loginForm"');
    expect(shellResponse.body).not.toContain('id="loginPanel"');
  });

  it('serves the control catalog and search API', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never)
    });

    const headers = await authenticatedHeaders(server);
    const [catalog, search] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/operator-console/catalog', headers }),
      server.inject({ method: 'GET', url: '/api/v1/operator-console/catalog/search?q=compose', headers })
    ]);
    await server.close();

    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toMatchObject({
      controls: expect.arrayContaining([expect.objectContaining({ id: 'bootstrap.DATABASE_URL' })]),
      actions: expect.arrayContaining([expect.objectContaining({ id: 'compose.bot.restart' })])
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'compose.bot.restart' })
    ]));
  });

  it('serves Tailscale access state and connect actions through the module route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const tailscale = {
      state: vi.fn(async () => ({ mode: 'compose-sidecar', serviceName: 'tailscale-operator-console', available: true })),
      connect: vi.fn(async () => ({ ok: true, serving: true })),
      disconnect: vi.fn(async () => ({ ok: true, serving: false })),
      setStartOnBoot: vi.fn(async (enabled: boolean) => ({ ok: true, startOnBoot: enabled }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never,
      tailscale: tailscale as never
    });

    const headers = await authenticatedHeaders(server);
    const [state, connect, startOnBoot] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/platform-settings/tailscale-access', headers }),
      server.inject({ method: 'POST', url: '/api/v1/platform-settings/tailscale-access/connect', payload: {}, headers }),
      server.inject({ method: 'PATCH', url: '/api/v1/platform-settings/tailscale-access/start-on-boot', payload: { enabled: false }, headers })
    ]);
    await server.close();

    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ serviceName: 'tailscale-operator-console', available: true });
    expect(connect.statusCode).toBe(200);
    expect(startOnBoot.statusCode).toBe(200);
    expect(tailscale.state).toHaveBeenCalledOnce();
    expect(tailscale.connect).toHaveBeenCalledOnce();
    expect(tailscale.setStartOnBoot).toHaveBeenCalledWith(false);
  });

  it('serves WhatsApp connection status through the module route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const profiles = {
      whatsappConnectionStatus: vi.fn(async (envFile = '.env') => ({
        envFile,
        botProfileId: envFile === '.env.bot-a' ? 'bot-a' : 'docker-local',
        appBaseUrl: 'http://bot:3000',
        runtimeStatus: {
          ok: true,
          runtime: 'whatsapp-web.js',
          botProfileId: envFile === '.env.bot-a' ? 'bot-a' : 'docker-local',
          whatsappEnabled: true,
          whatsappReady: false,
          state: 'starting',
          pairingCode: {
            code: 'ABCD1234',
            receivedAt: '2026-06-23T10:00:00.000Z'
          },
          qrCode: {
            value: 'qr-session-value',
            receivedAt: '2026-06-23T10:00:00.000Z',
            matrix: ['101', '010', '101']
          }
        }
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: profiles as never,
      operations: {} as never
    });

    const headers = await authenticatedHeaders(server);
    const [response, instanceResponse] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/wa-accounts-bot-profiles/connection', headers }),
      server.inject({ method: 'GET', url: '/api/v1/profiles/.env.bot-a/wa-account-connection', headers })
    ]);
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(instanceResponse.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      runtimeStatus: {
        pairingCode: {
          code: 'ABCD1234'
        },
        qrCode: {
          matrix: ['101', '010', '101']
        }
      }
    });
    expect(instanceResponse.json()).toMatchObject({
      envFile: '.env.bot-a',
      botProfileId: 'bot-a',
      runtimeStatus: { botProfileId: 'bot-a' }
    });
    expect(profiles.whatsappConnectionStatus).toHaveBeenCalledWith();
    expect(profiles.whatsappConnectionStatus).toHaveBeenCalledWith('.env.bot-a');
  });

  it('serves non-empty static operator-console assets', async () => {
    const appAsset = '/app.js?v=20260625-mobile-console';
    const repoRoot = process.cwd();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const [html, js, cacheBustedJs] = await Promise.all([
      server.inject({ method: 'GET', url: '/' }),
      server.inject({ method: 'GET', url: '/app.js' }),
      server.inject({ method: 'GET', url: appAsset })
    ]);
    await server.close();

    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('<div id="app">');
    expect(html.body).toContain(appAsset);
    expect(html.headers['cache-control']).toBe('no-store');
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('async function init()');
    expect(js.headers['cache-control']).toBe('no-store');
    expect(cacheBustedJs.statusCode).toBe(200);
    expect(cacheBustedJs.body).toContain('location.hash = page.id;');
  });

  it('renders WhatsApp pairing flow controls on the connection tab', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');

    expect(app).toContain('/api/v1/profiles/${encodeURIComponent(profile.envFile)}/wa-account-connection');
    expect(app).toContain('/wa-account-connection`).catch');
    expect(app).toContain('async function renderWaAccountsBotProfiles');
    expect(app).toContain('WhatsApp Accounts');
    expect(app).toContain('Bot Profiles');
    expect(app).toContain('Create Bot Profile');
    expect(app).toContain('renderWhatsAppAccountCards');
    expect(app).toContain('renderBotProfileManager');
    expect(app).toContain('data-account-name-form');
    expect(app).toContain('data-profile-name-form');
    expect(app).toContain('data-profile-account-form');
    expect(app).toContain('data-account-add-profile-form');
    expect(app).toContain('data-remove-profile-account');
    expect(app).toContain('/api/v1/profiles/${encodeURIComponent(envFile)}/account');
    expect(app).toContain('Remove from account');
    expect(app).toContain('data-default-placeholder');
    expect(app).toContain('data-profile-action="restart"');
    expect(app).toContain('data-profile-action="delete"');
    expect(app).toContain("profile.envFile === '.env'");
    expect(app).toContain('Base profile');
    expect(app).toContain('data-whatsapp-profile-settings-form');
    expect(app).toContain("cache: 'no-store'");
    expect(app).toContain('One-time pairing code');
    expect(app).toContain('data-whatsapp-action="start-pairing"');
    expect(app).toContain('data-pair-label="Pair"');
    expect(app).toContain('data-link-method');
    expect(app).toContain('Request pairing code');
    expect(app).toContain('data-runtime-state');
    expect(app).toContain('Pairing code active');
    expect(app).toContain('function hasActivePairingCode');
    expect(app).toContain('data-whatsapp-action="compose.bot.start"');
    expect(app).toContain('data-whatsapp-action="compose.bot.restart"');
    expect(app).toContain('whatsapp.pairing.request');
    expect(app).toContain('requestPairingAfterBridge');
    expect(app).toContain('envFile }');
    expect(app).toContain('Pairing code requested.');
    expect(app).toContain('data-whatsapp-action="whatsapp.session.unpair"');
    expect(app).toContain('data-bridge-reachable');
    expect(app).toContain('shouldPrepareRuntimeBridge');
    expect(app).toContain("bridgeReachable === 'false'");
    expect(app).toContain('waitForWhatsAppBridge(envFile)');
    expect(app).toContain('unpairAfterBridge');
    expect(app).toContain('confirmDangerous');
    expect(app).toContain('Unpair requested.');
    expect(app).toContain('Bot runtime bridge did not become reachable.');
    expect(app).toContain("['disconnected', 'failed'].includes(runtimeState)");
    expect(app).toContain('Unpair');
    expect(app).toContain('runtime?.lastError');
    expect(app).toContain('function pairingCodeBlock');
    expect(app).toContain('function qrCodeBlock');
    expect(app).toContain('function renderQrCanvases');
    expect(app).toContain('data-qr-matrix');
    expect(app).toContain('WHATSAPP_CONNECTION_REFRESH_MS');
    expect(app).toContain('whatsappConnectionStatusHost');
    expect(app).toContain('function scheduleWhatsAppConnectionRefresh');
    expect(app).toContain('function shouldDeferWaAccountRefresh');
    expect(app).toContain('function refreshWhatsAppConnectionStatus');
    expect(app).toContain('function waitForWhatsAppBridge');
    expect(app).toContain('Waiting for bot health');
    expect(app).toContain('type="tel" inputmode="tel" autocomplete="tel"');
    expect(app).toContain('function wireProfileLifecycleControls');
    expect(app).not.toContain('Pair WA Account');
    expect(app).not.toContain('Bot Account Lifecycle');
    expect(app).not.toContain('Use WA displayName');
    expect(app).not.toContain('Start with operator console');
  });

  it('defaults bot profiles to manual operator-console boot start', () => {
    const settings = loadProfileSettings({}, path.join(makeTempDir(), '.env.missing'));
    const input = normalizeCreateProfileInput({
      botProfileId: 'bot-a',
      appPort: 3210,
      settings: {}
    });
    const explicit = normalizeCreateProfileInput({
      botProfileId: 'bot-b',
      appPort: 3211,
      settings: { startOnOperatorConsoleBoot: true }
    });

    expect(settings.startOnOperatorConsoleBoot).toBe(false);
    expect(input.settings.startOnOperatorConsoleBoot).toBe(false);
    expect(explicit.settings.startOnOperatorConsoleBoot).toBe(true);
  });

  it('renders subowner management controls on access permissions', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');

    expect(app).toContain("operatorAction('subowner.list')");
    expect(app).toContain("operatorAction('subowner.audit'");
    expect(app).toContain("operatorAction('account.list')");
    expect(app).toContain("operatorAction('account.refreshKnownAccounts')");
    expect(app).toContain("actionId: 'account.setKnownType'");
    expect(app).toContain("actionId: 'account.setAccessPlane'");
    expect(app).toContain("actionId: 'account.setScopedRole'");
    expect(app).toContain('Known Accounts');
    expect(app).toContain('function knownAccountsPanel');
    expect(app).toContain('<th>LID</th>');
    expect(app).toContain('data-account-scope-role');
    expect(app).toContain('knownAccountsRefreshButton');
    expect(app).toContain('knownType');
    expect(app).not.toContain("panel('Assignments'");
    expect(app).not.toContain("panel('Overrides'");
    expect(app).toContain('id="subownerAccountFilter"');
    expect(app).toContain('data-subowner-account-option');
    expect(app).toContain('data-subowner-account-checkbox');
    expect(app).toContain('id="subownerGrantButton"');
    expect(app).toContain('Make subowner');
    expect(app).toContain('id="subownerRevokeButton"');
    expect(app).toContain('Revoke subowner');
    expect(app).toContain('function filterSubownerAccounts');
    expect(app).toContain('function selectedSubownerTargets');
    expect(app).toContain("actionId: 'subowner.grant'");
    expect(app).toContain("actionId: 'subowner.revoke'");
    expect(app).not.toContain("operatorAction('owner.list'");
    expect(app).not.toContain("operatorAction('owner.accept'");
    expect(app).not.toContain('subownerAcceptForm');
    expect(app).not.toContain('Pending session ID');
    expect(app).not.toContain('Subowner WID');
  });

  it('serves structured known accounts and replaces scoped roles through account actions', async () => {
    const accountList = vi.spyOn(AccountManager.prototype, 'listKnownAccountInventory').mockResolvedValue({
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact'],
      accessPlanes: ['none', 'bot_admin', 'group_admin', 'group_member'],
      roles: ['member', 'scope_admin'],
      groupParticipantSync: [],
      rows: [{
        identityId: 'identity-1',
        displayName: 'Diogo Batista',
        wid: '351928338869@c.us',
        lid: '118000720031768@lid',
        knownType: 'bot_group',
        accessPlane: 'group_member',
        accessPlanes: ['group_member'],
        scopesAndRoles: [{
          scopeId: 'scope-1',
          scopeName: 'Vamos testar o Magnelson',
          groupId: 'group-1',
          groupWid: '120363425818396328@g.us',
          groupDisplayName: 'Vamos testar o Magnelson',
          roleName: 'member'
        }],
        botContact: true
      }]
    });
    const listAssignments = vi.spyOn(PermissionManager.prototype, 'listAssignments').mockResolvedValue([{
      id: 'assignment-1',
      principalWid: '351928338869@c.us',
      principalDisplayName: 'Diogo Batista',
      roleName: 'member',
      scopeId: 'scope-1',
      scopeName: 'Vamos testar o Magnelson',
      createdAt: new Date('2026-06-24T00:00:00.000Z')
    }]);
    const revokeRole = vi.spyOn(PermissionManager.prototype, 'revokeRole').mockResolvedValue(1);
    const grantRole = vi.spyOn(PermissionManager.prototype, 'grantRole').mockResolvedValue();
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, {} as never);

    await expect(operations.executeOperatorConsoleAction('account.list', {})).resolves.toMatchObject({
      ok: true,
      result: {
        rows: [{
          displayName: 'Diogo Batista',
          wid: '351928338869@c.us',
          lid: '118000720031768@lid'
        }]
      }
    });
    await expect(operations.executeOperatorConsoleAction('account.setScopedRole', {
      wid: '351928338869@c.us',
      scopeId: 'scope-1',
      roleName: 'scope_admin',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { ok: true, targetWid: '351928338869@c.us', scopeId: 'scope-1', roleName: 'scope_admin', revoked: 1 }
    });
    expect(accountList).toHaveBeenCalledOnce();
    expect(listAssignments).toHaveBeenCalledWith({ kind: 'identity', value: '351928338869@c.us' });
    expect(revokeRole).toHaveBeenCalledWith(expect.objectContaining({
      targetWid: '351928338869@c.us',
      roleName: 'member',
      scopeId: 'scope-1'
    }));
    expect(grantRole).toHaveBeenCalledWith(expect.objectContaining({
      targetWid: '351928338869@c.us',
      roleName: 'scope_admin',
      scopeId: 'scope-1'
    }));
  });

  it('grants and revokes selected subowners without legacy owner action paths', async () => {
    const getOwnerWid = vi.spyOn(OwnerManager.prototype, 'getOwnerWid').mockResolvedValue('owner@c.us');
    const grantSubowner = vi.spyOn(OwnerManager.prototype, 'grantSubownerByOwner').mockResolvedValue(true);
    const revokeSubowner = vi.spyOn(OwnerManager.prototype, 'revokeSubownerByOwner')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, {} as never);

    await expect(operations.executeOperatorConsoleAction('subowner.grant', {
      targetWids: ['b@c.us', 'a@c.us', 'a@c.us'],
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: {
        results: [
          { targetWid: 'a@c.us', granted: true },
          { targetWid: 'b@c.us', granted: true }
        ]
      }
    });
    await expect(operations.executeOperatorConsoleAction('subowner.revoke', {
      targetWids: ['c@c.us', 'd@c.us'],
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: {
        results: [
          { targetWid: 'c@c.us', revoked: true },
          { targetWid: 'd@c.us', revoked: false }
        ]
      }
    });
    await expect(operations.executeOperatorConsoleAction('subowner.revoke', {
      targetWid: 'c@c.us',
      confirm: true
    })).rejects.toThrow();
    await expect(operations.executeOperatorConsoleAction('owner.accept', {
      sessionId: 'session-1',
      confirm: true
    })).rejects.toMatchObject({ statusCode: 404 });
    await expect(operations.executeOperatorConsoleAction('owner.revoke', {
      targetWid: 'c@c.us',
      confirm: true
    })).rejects.toMatchObject({ statusCode: 404 });

    expect(getOwnerWid).toHaveBeenCalledTimes(2);
    expect(grantSubowner).toHaveBeenNthCalledWith(1, 'owner@c.us', 'a@c.us');
    expect(grantSubowner).toHaveBeenNthCalledWith(2, 'owner@c.us', 'b@c.us');
    expect(revokeSubowner).toHaveBeenNthCalledWith(1, 'owner@c.us', 'c@c.us');
    expect(revokeSubowner).toHaveBeenNthCalledWith(2, 'owner@c.us', 'd@c.us');
  });

  it('saves remote access settings without echoing the admin token', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'OPERATOR_CONSOLE_HOST=127.0.0.1\nOPERATOR_CONSOLE_PORT=3100\n', 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const setBootServiceEnabled = vi.fn(() => ({
      serviceName: 'wa-bot-operator-console-default.service',
      unitPath: path.join(repoRoot, 'user.service'),
      warnings: []
    }));
    const db = remoteAccessDb();
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: new OperatorConsoleProfileService(config, { setBootServiceEnabled, db: db as never }),
      operations: {} as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/platform-settings/remote-access',
      headers: await authenticatedHeaders(server),
      payload: {
        operatorConsoleHost: '100.94.230.31',
        operatorConsolePort: 3100,
        operatorConsolePublicOrigin: 'http://100.94.230.31:3100',
        operatorConsoleAdminToken: 'secret-token',
        clearOperatorConsoleAdminToken: false,
        operatorConsoleAllowedOrigins: 'http://100.94.230.31:3100',
        operatorConsoleAllowBroadBind: false,
        operatorConsoleStartOnBoot: true
      }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      saved: {
        host: '100.94.230.31',
        port: 3100,
        publicOrigin: 'http://100.94.230.31:3100',
        remoteEnabled: true,
        requireAuth: true,
        adminTokenConfigured: true,
        startOnBoot: true
      },
      restartRequired: true
    });
    expect(setBootServiceEnabled).toHaveBeenCalledWith({
      repoRoot,
      envFile: '.env',
      enabled: true
    });
    expect(response.body).not.toContain('secret-token');
    const envText = readFileSync(path.join(repoRoot, '.env'), 'utf8');
    expect(envText).toContain('OPERATOR_CONSOLE_HOST=100.94.230.31');
    expect(envText).not.toContain('OPERATOR_CONSOLE_REMOTE_ENABLED');
    expect(envText).not.toContain('OPERATOR_CONSOLE_AUTH_REQUIRED');
    expect(envText).not.toContain('OPERATOR_CONSOLE_OPEN_BROWSER');
    expect(envText).toContain('OPERATOR_CONSOLE_ADMIN_TOKEN=secret-token');
    expect(envText).not.toContain('OPERATOR_CONSOLE_START_ON_BOOT');
    expect(db.rows.get('operatorConsole.startOnBoot')?.valueJson).toBe(true);
  });

  it('writes a browser-free user systemd service for operator console boot start', () => {
    const repoRoot = makeTempDir();
    const homeDir = makeTempDir();
    const calls: Array<{ command: string; args: string[] }> = [];

    const result = setOperatorConsoleBootServiceEnabled({
      repoRoot,
      envFile: '.env.bot-a',
      enabled: true,
      deps: {
        platform: 'linux',
        homeDir,
        env: { USER: 'sidecar' } as NodeJS.ProcessEnv,
        commandExists: (command) => ['systemctl', 'loginctl'].includes(command),
        runCommand: (command, args) => {
          calls.push({ command, args });
          return { status: 0, stdout: command === 'loginctl' && args.includes('--value') ? 'yes\n' : '', stderr: '' };
        }
      }
    });

    const unit = readFileSync(result.unitPath, 'utf8');
    expect(result.serviceName).toBe('wa-bot-operator-console-env-bot-a.service');
    expect(unit).toContain(`WorkingDirectory=${repoRoot}`);
    expect(unit).toContain('Environment="NO_OPEN=1"');
    expect(unit).not.toContain('OPERATOR_CONSOLE_OPEN_BROWSER');
    expect(unit).toContain('ExecStart="docker" "compose" "--env-file" ".env.bot-a" "-p" "wa-bot-bot-a" "up" "operator-console"');
    expect(unit).toContain('WantedBy=default.target');
    expect(calls).toEqual([
      { command: 'systemctl', args: ['--user', 'daemon-reload'] },
      { command: 'systemctl', args: ['--user', 'enable', result.serviceName] },
      { command: 'loginctl', args: ['show-user', 'sidecar', '--property=Linger', '--value'] }
    ]);
  });

  it('reports missing migration tables without calling table-specific models', async () => {
    const db = {
      $queryRaw: vi.fn(async () => [{ table_name: 'GroupRegistry' }])
    };
    const operations = new OperatorConsoleOperationsService(db as never, {} as never);

    await expect(operations.databaseStatus()).resolves.toMatchObject({
      ok: false,
      connected: true,
      migrated: false,
      reason: 'schema-missing',
      missingTables: expect.arrayContaining(['PluginInstallation'])
    });
    await expect(operations.overview()).resolves.toMatchObject({
      database: {
        ok: false,
        reason: 'schema-missing'
      },
      plugins: {
        installed: 0
      }
    });
  });

  it('builds language control-panel data from source packs and installed rows', async () => {
    const repoRoot = makeTempDir();
    writeLanguagePackSource(repoRoot, 'pt-PT', {
      packId: 'community.pt-pt',
      version: '0.1.0',
      locale: 'pt-PT',
      displayName: 'Portuguese (Portugal)',
      namespaces: ['core']
    });
    const sourcePath = path.join(repoRoot, 'language-packs', 'pt-PT');
    const db = migratedLanguageDb({
      installedPacks: [{
        botProfileId: 'docker-local',
        scopeKind: 'GLOBAL',
        scopeId: 'global',
        packId: 'community.pt-pt',
        version: '0.1.0',
        locale: 'pt-PT',
        displayName: 'Portuguese (Portugal)',
        enabled: true,
        source: sourcePath,
        updatedAt: new Date('2026-06-21T09:00:00.000Z')
      }]
    });
    const operations = new OperatorConsoleOperationsService(db as never, appConfig({ BOT_PROFILE_ID: 'docker-local' }), repoRoot);

    await expect(operations.languagePackControlPanel()).resolves.toMatchObject({
      defaultLocale: 'en',
      installedLocales: ['en', 'pt-PT'],
      sourcePacks: [
        expect.objectContaining({
          valid: true,
          locale: 'pt-PT',
          installedCount: 1,
          installedScopes: [{ kind: 'GLOBAL', subjectId: 'global', enabled: true }]
        })
      ],
      installedPacks: [
        expect.objectContaining({
          locale: 'pt-PT',
          enabled: true
        })
      ]
    });
  });

  it('serves official events calendar subscriptions through scoped tokens', async () => {
    const repoRoot = makeTempDir();
    const calendarPath = path.join(repoRoot, 'docker-local', 'official.events', 'exports', 'calendar', 'scope-1.ics');
    mkdirSync(path.dirname(calendarPath), { recursive: true });
    writeFileSync(calendarPath, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'utf8');
    const manager = {
      resolveConfig: vi.fn(async () => ({
        config: {
          enabled: true,
          timezone: 'UTC',
          calendar: {
            enabled: true,
            directory: 'calendar',
            subscriptionToken: 'calendar-token'
          }
        }
      })),
      configure: vi.fn(async () => undefined)
    };
    vi.spyOn(PluginStoreService.prototype, 'createPluginManager').mockResolvedValue(manager as never);
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(
      db as never,
      appConfig({ BOT_PROFILE_ID: 'docker-local', PLUGIN_DATABASE_DIR: repoRoot }),
      repoRoot,
      { publicOrigin: 'https://console.example.test' }
    );

    await expect(operations.eventsCalendarSubscriptionInfo({ scopeId: 'scope-1' })).resolves.toMatchObject({
      tokenConfigured: true,
      url: 'https://console.example.test/api/v1/plugins/official.events/calendar/scope-1.ics?token=calendar-token'
    });
    await expect(operations.eventsCalendarSubscriptionDocument({ scopeId: 'scope-1' }, { token: 'calendar-token' }))
      .resolves.toMatchObject({ mimeType: 'text/calendar; charset=utf-8', body: expect.stringContaining('BEGIN:VCALENDAR') });
    await expect(operations.eventsCalendarSubscriptionDocument({ scopeId: 'scope-1' }, { token: 'wrong' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(operations.rotateEventsCalendarSubscriptionToken({ scopeId: 'scope-1' }))
      .resolves.toMatchObject({ tokenConfigured: true, url: expect.stringContaining('token=') });
    expect(manager.configure).toHaveBeenCalledWith('official.events', 'scope-1', expect.objectContaining({
      calendar: expect.objectContaining({
        subscriptionToken: expect.any(String)
      })
    }));
  });

  it('serves official events calendar feeds without operator-console auth when tokenized', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const operations = {
      eventsCalendarSubscriptionDocument: vi.fn(async () => ({
        filename: 'scope-1.ics',
        mimeType: 'text/calendar; charset=utf-8',
        body: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.events/calendar/scope-1.ics?token=calendar-token'
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('inline; filename="scope-1.ics"');
    expect(response.headers['content-type']).toContain('text/calendar');
    expect(response.body).toContain('BEGIN:VCALENDAR');
    expect(operations.eventsCalendarSubscriptionDocument).toHaveBeenCalledWith(
      { scopeId: 'scope-1' },
      { token: 'calendar-token' }
    );
  });

  it('generates language packs under the repo language-packs directory', async () => {
    const repoRoot = makeTempDir();
    const operations = new OperatorConsoleOperationsService(
      migratedLanguageDb() as never,
      appConfig({ BOT_PROFILE_ID: 'docker-local' }),
      repoRoot
    );

    const result = await operations.generateLanguagePackForOperator({
      locale: 'pt-BR',
      outDir: 'language-packs/pt-BR',
      packId: 'community.pt-br',
      displayName: 'Portuguese (Brazil)',
      placeholderMode: 'todo',
      obsoleteKeyStrategy: 'keep',
      check: false,
      install: false
    });

    expect(result).toMatchObject({
      checked: false,
      manifest: {
        locale: 'pt-BR',
        packId: 'community.pt-br',
        displayName: 'Portuguese (Brazil)'
      },
      summary: {
        counts: expect.objectContaining({
          added: expect.any(Number),
          missingTranslations: expect.any(Number)
        })
      }
    });
    expect(JSON.parse(readFileSync(path.join(repoRoot, 'language-packs', 'pt-BR', 'language-pack.json'), 'utf8'))).toMatchObject({
      locale: 'pt-BR',
      packId: 'community.pt-br'
    });
  });

  it('rejects language-pack generation outside language-packs', async () => {
    const repoRoot = makeTempDir();
    const operations = new OperatorConsoleOperationsService(
      migratedLanguageDb() as never,
      appConfig({ BOT_PROFILE_ID: 'docker-local' }),
      repoRoot
    );

    await expect(operations.generateLanguagePackForOperator({
      locale: 'pt-BR',
      outDir: '../outside',
      check: false,
      install: false
    })).rejects.toMatchObject({
      statusCode: 400
    });
  });

  it('wires manifest-driven navigation to page ids', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');

    expect(app).toContain('location.hash = page.id;');
    expect(app).not.toContain('location.hash = id;');
  });

  it('does not keep legacy browser-launch wrapper paths', () => {
    const packageJson = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));

    expect(packageJson.scripts).not.toHaveProperty('operator-console:open');
    expect(() => readFileSync(path.resolve('scripts/start-and-open-operator-console.mjs'), 'utf8')).toThrow();
    expect(() => readFileSync(path.resolve('scripts/open-operator-console.mjs'), 'utf8')).toThrow();
    expect(() => readFileSync(path.resolve('start-and-open-operator-console'), 'utf8')).toThrow();
  });

  it('splits plugin acquisition and installed-plugin management surfaces', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');
    const css = readFileSync(path.resolve('public/operator-console/styles.css'), 'utf8');

    expect(app).toContain('/api/v1/plugin-store');
    for (const label of ['WABS', 'Downloaded Plugins', 'Registry Sources', 'Package', 'Scopes', 'Settings', 'Safety', 'Health']) {
      expect(app).toContain(label);
    }
    expect(app).toContain('function renderPluginCatalog');
    expect(app).toContain('function renderPluginManagement');
    expect(app).toContain('function renderPluginManagementDetail');
    expect(app).toContain('pluginManagementPageId');
    expect(app).toContain('plugin-management');
    expect(app).not.toContain('plugin-settings');
    expect(app.indexOf('pluginSideloadForm')).toBeGreaterThan(app.indexOf('function renderPluginAdvanced'));
    expect(app.indexOf('pluginSideloadForm')).toBeGreaterThan(app.indexOf('function renderPluginDiscover'));
    expect(app).toContain('function renderOfficialEventsSettings');
    expect(app).toContain('data-events-settings');
    expect(app).toContain('data-events-template-builder');
    expect(app).toContain('data-events-template-token-source');
    expect(app).toContain('creatorDisplayName');
    expect(app).not.toContain('Start time key<input');
    expect(app).not.toContain('Calendar location key<input');
    expect(app).toContain('/api/v1/plugins/official.events/calendar/');
    expect(app).toContain('plugin.official.events.eventProfiles');
    expect(css).toContain('.events-settings-surface');
    expect(css).toContain('.events-profile-grid');
    expect(css).toContain('.events-template-builder');
    expect(css).toContain('.events-question-card');
  });

  it('renders expanded scope dump data in the operator-console scopes page', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');
    const css = readFileSync(path.resolve('public/operator-console/styles.css'), 'utf8');

    expect(app).toContain('function renderScopeDumpDetails');
    expect(app).toContain('function renderScopeCards');
    expect(app).toContain('Scope Lifecycle');
    expect(app).toContain('Scope Cards');
    expect(app).toContain('function renderCurrentScopeGroupInventory');
    expect(app).toContain('function selectCurrentGroupsScope');
    expect(app).toContain('function changeCurrentScopeGroupMembership');
    expect(app).toContain('currentScopeSelect');
    expect(app).toContain('refreshGroupsButton');
    expect(app).toContain('data-current-scope-group-action');
    expect(app).toContain('Current scope');
    expect(app).toContain('data-scope-plugin-action');
    expect(app).toContain('data-scope-plugin-config-input');
    expect(app).toContain('data-scope-role-select');
    expect(app).toContain('data-scope-archive-toggle');
    expect(app).toContain('data-scope-archive-policy-input');
    expect(app).toContain('Automatic capture');
    expect(app).toContain('Archive this scope');
    expect(app).toContain('Include commands');
    expect(app).toContain('scopePolicies');
    expect(app).not.toContain('Require managed groups');
    expect(app).not.toContain('Require scoped groups');
    expect(app).not.toContain('data-policy-key="requireManagedGroup"');
    expect(app).not.toContain('data-policy-key="requireScope"');
    expect(app).toContain("operatorAction('group.newScope'");
    expect(app).toContain("'group.detach' : 'group.attach'");
    expect(app).toContain("operatorAction('plugin.config'");
    expect(app).toContain("operatorAction('permission.grant'");
    expect(app).not.toContain('data-scope-attach-form');
    expect(app).not.toContain('data-scope-detach-group');
    expect(app).toContain('Plugin Instances');
    expect(app).toContain('Plugin Quotas');
    expect(app).toContain('Chat Archive');
    expect(app).toContain('FlowSession');
    expect(app).toContain('PermissionOverride');
    expect(app).toContain('IdentityAccessRecord');
    expect(app).toContain('CommunityInheritancePolicy');
    expect(app).toContain('Permission Overrides');
    expect(app).toContain('Recent Audit');
    expect(css).toContain('.scope-archive-form');
    expect(css).toContain('.group-scope-toolbar');
    expect(css).toContain('.scope-group-inventory-row');
    expect(css).toContain('grid-template-columns: 1fr;');
  });

  it('renders managed-group chat archive replay controls', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');
    const css = readFileSync(path.resolve('public/operator-console/styles.css'), 'utf8');

    expect(app).toContain('/api/v1/groups?filter=ENROLLED');
    expect(app).toContain('/api/v1/chat/archive-replay');
    expect(app).toContain('function chatArchiveManagedGroupsBody');
    expect(app).toContain('data-chat-archive-managed-group');
    expect(app).toContain('data-chat-archive-select-all');
    expect(app).toContain('Archive chats');
    expect(css).toContain('.archive-managed-group-row');
    expect(css).toContain('.archive-replay-summary');
  });

  it('downloads and opens chat archive exports from the operator-console UI', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');

    expect(app).toContain('data-chat-archive-download-open');
    expect(app).toContain('async function downloadAndOpenChatArchive');
    expect(app).toContain("window.open('about:blank', '_blank')");
    expect(app).toContain('triggerBrowserDownload(blobUrl, filename)');
    expect(app).toContain('openDownloadedChatArchive(previewWindow, blobUrl)');
    expect(app).toContain('chatArchiveFilenameFromDisposition');
    expect(app).not.toContain('window.location.assign(chatArchiveExportUrl');
  });

  it('serves scope dump data from the scopes API route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      scopesDump: vi.fn(async () => [{
        id: 'scope-1',
        name: 'Ops',
        kind: 'SINGLE_GROUP',
        pluginInstances: [{ pluginId: 'official.moderation-basic', enabled: true }]
      }])
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const response = await server.inject({ method: 'GET', url: '/api/v1/scopes', headers: await authenticatedHeaders(server) });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({
      id: 'scope-1',
      pluginInstances: [expect.objectContaining({ pluginId: 'official.moderation-basic' })]
    })]);
    expect(operations.scopesDump).toHaveBeenCalledOnce();
  });

  it('exposes command parity and catalog action forms in the operator-console UI', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');

    expect(app).toContain('operatorConsoleActionForm');
    expect(app).toContain('renderTailscaleAccess');
    expect(app).toContain('/api/v1/platform-settings/tailscale-access/connect');
    expect(app).toContain('/api/v1/platform-settings/tailscale-access/start-on-boot');
    expect(app).toContain('/api/v1/language-packs/control-panel');
    expect(app).toContain('PLATFORM_SETTINGS_PAGE_IDS');
    expect(app).toContain('operator-console-settings');
    expect(app).toContain('platform-language');
    expect(app).toContain('platform-remote-access');
    expect(app).toContain('secret-resolution');
    expect(app).toContain('app-bootstrap');
    expect(app).toContain('database-settings');
    expect(app).toContain('isPlatformSettingsPage(page)');
    expect(app).toContain('platformRemoteAccessBody');
    expect(app).toContain('tailscaleStartOnBoot');
    expect(app).toContain('data-platform-language-form');
    expect(app).toContain('data-scope-language-select');
    expect(app).toContain('data-scope-language-source-path');
    expect(app).toContain('scopeLanguageLocaleChoices');
    expect(app).toContain('changeScopeLanguage');
    expect(app).toContain("operatorAction('language.install'");
    expect(app).toContain('name="scopeKind" value="GLOBAL"');
    expect(app).toContain('Install Platform');
    expect(app).not.toContain("page === 'platform-settings'");
    expect(app).not.toContain("page === 'language'");
    expect(app).not.toContain('Install scope');
    expect(app).not.toContain('Install Global');
    expect(app).toContain('Starting Tailscale sidecar...');
    expect(app).toContain('Connecting...');
    expect(app).toContain('const restoreButtons = setTailscaleActionPending');
    expect(app).toContain('action.apiPath');
    expect(app).toContain('operatorConsoleStatus');
    expect(app).toContain('renderCommandParity');
    expect(app).toContain('renderAdvancedCatalog');
    expect(app).toContain('data-compose-action');
    expect(app).toContain('waitForBotLifecycleAction');
    expect(app).toContain("actionId === 'compose.bot.stop'");
    expect(app).toContain('refreshGroupsButton');
    expect(app).toContain("runGroupsAction('group.discover')");
    expect(app).not.toContain('refreshContactsButton');
    expect(app).not.toContain("runGroupsAction('account.refreshContacts')");
  });

  it('auto-saves ordinary catalog controls without reloading the page', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');
    const wireControlForms = app.slice(
      app.indexOf('function wireControlForms'),
      app.indexOf('function catalogControlDescriptorFromForm')
    );

    expect(app).toContain('function controlRequiresManualSave');
    expect(app).toContain('Auto-save');
    expect(app).toContain("input.addEventListener(eventName");
    expect(app).toContain('void saveControlForm(form, { confirmDangerous: true });');
    expect(app).toContain("descriptor?.dangerous");
    expect(app).not.toContain("descriptor?.sensitivity?.sensitive || descriptor?.ui?.widget === 'secret'");
    expect(wireControlForms).not.toContain('await loadPage()');
  });

  it('uses the standalone login page for entry auth and an overlay for action reauth', () => {
    const app = readFileSync(path.resolve('public/operator-console/app.js'), 'utf8');
    const login = readFileSync(path.resolve('public/operator-console/login.js'), 'utf8');

    expect(app).toContain("location.replace('/login.html?next='");
    expect(app).toContain('function openReauthDialog');
    expect(app).toContain("overlay.className = 'dialog-overlay'");
    expect(app).toContain('function operatorActionApi');
    expect(login).toContain("fetch('/api/v1/auth/session'");
    expect(app).not.toContain('loginPanel');
    expect(app).not.toContain('loginForm');
    expect(app).not.toContain('loginWithToken');
  });

  it('does not keep the legacy read-only plugins API route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const response = await server.inject({ method: 'GET', url: '/api/v1/plugins', headers: await authenticatedHeaders(server) });
    await server.close();

    expect(response.statusCode).toBe(404);
  });

  it('rejects OFFICIAL trust from the operator console trust endpoint', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const operations = {
      trustPlugin: vi.fn()
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/trust',
      headers: await authenticatedHeaders(server),
      payload: { pluginId: 'vendor.plugin', trustLevel: 'OFFICIAL' }
    });
    await server.close();

    expect(response.statusCode).toBe(400);
    expect(operations.trustPlugin).not.toHaveBeenCalled();
  });

  it('routes generic operator-console actions through the operations service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      executeOperatorConsoleAction: vi.fn(async (actionId: string, body: unknown) => ({ ok: true, actionId, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/operator-console/actions/group.restore',
      headers: await authenticatedHeaders(server),
      payload: { chatId: '123@g.us', confirm: true }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(operations.executeOperatorConsoleAction).toHaveBeenCalledWith('group.restore', {
      chatId: '123@g.us',
      confirm: true
    });
  });

  it('routes chat archive replay through the operations service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      chatArchiveReplay: vi.fn(async (body: unknown) => ({ ok: true, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const payload = { chatIds: ['123@g.us'], confirm: true, limit: 25 };
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/chat/archive-replay',
      headers: await authenticatedHeaders(server),
      payload
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(operations.chatArchiveReplay).toHaveBeenCalledWith(payload);
  });

  it('routes bot lifecycle catalog actions through the instance service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const profiles = {
      launcherState: vi.fn(async () => ({
        selectedEnvFile: '.env',
        profiles: [{ envFile: '.env' }],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: true,
          requireAuth: true,
          logs: ''
        }
      })),
      restartBot: vi.fn(async () => undefined),
      stopBot: vi.fn(async () => undefined),
      deleteProfile: vi.fn(async (envFile: string) => ({ envFile, botProfileId: 'bot-a', deleted: true })),
      assignProfileToAccount: vi.fn(async (envFile: string, input: { botAccountId: string }) => ({
        envFile,
        botAccountId: input.botAccountId,
        botProfileId: 'bot-a'
      })),
      profileState: vi.fn(async (envFile: string) => ({
        envFile,
        bot: { running: false, managed: false }
      }))
    };
    const operations = {
      executeOperatorConsoleAction: vi.fn()
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: profiles as never,
      operations: operations as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/operator-console/actions/compose.bot.stop',
      headers: await authenticatedHeaders(server),
      payload: { envFile: '.env.bot-a' }
    });
    const restartResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/profiles/.env.bot-a/restart',
      headers: await authenticatedHeaders(server),
      payload: {}
    });
    const deleteResponse = await server.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/.env.bot-a',
      headers: await authenticatedHeaders(server)
    });
    const assignResponse = await server.inject({
      method: 'PATCH',
      url: '/api/v1/profiles/.env.bot-a/account',
      headers: await authenticatedHeaders(server),
      payload: { botAccountId: 'account-b', botAccountDisplayName: 'Support WA' }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      envFile: '.env.bot-a',
      bot: { running: false }
    });
    expect(profiles.stopBot).toHaveBeenCalledWith('.env.bot-a');
    expect(profiles.profileState).toHaveBeenCalledWith('.env.bot-a');
    expect(restartResponse.statusCode).toBe(200);
    expect(profiles.restartBot).toHaveBeenCalledWith('.env.bot-a');
    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ envFile: '.env.bot-a', botProfileId: 'bot-a', deleted: true });
    expect(profiles.deleteProfile).toHaveBeenCalledWith('.env.bot-a');
    expect(assignResponse.statusCode).toBe(200);
    expect(assignResponse.json()).toMatchObject({ envFile: '.env.bot-a', botAccountId: 'account-b' });
    expect(profiles.assignProfileToAccount).toHaveBeenCalledWith('.env.bot-a', {
      botAccountId: 'account-b',
      botAccountDisplayName: 'Support WA'
    });
    expect(operations.executeOperatorConsoleAction).not.toHaveBeenCalled();
  });

  it('reports command-to-console parity status', () => {
    const inventory = new OperatorConsoleOperationsService({} as never, {} as never).commandInventory();
    const byCommand = new Map(inventory.map((command) => [command.command, command]));

    expect(byCommand.get('/gm restore')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['group.restore']
    });
    expect(byCommand.get('/gm discover')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['group.discover']
    });
    expect(byCommand.get('/ops outbox-retry')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['outbox.retry']
    });
    expect(byCommand.get('/language install')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['language.install']
    });
    expect(byCommand.get('/om revoke')).toMatchObject({
      operatorConsoleStatus: 'missing',
      operatorConsoleActionIds: []
    });
    expect(byCommand.get('/om accept')).toMatchObject({
      operatorConsoleStatus: 'missing',
      operatorConsoleActionIds: []
    });
    expect(byCommand.get('/so revoke')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['subowner.revoke']
    });
    expect(byCommand.get('/am inspect')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['account.inspect']
    });
    expect(byCommand.get('/am refresh-contacts')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['account.refreshContacts']
    });
    expect(
      inventory.filter((command) =>
        command.plane === 'bot_admin' &&
        !command.command.startsWith('/om ') &&
        command.operatorConsoleStatus !== 'implemented'
      )
    ).toEqual([]);
  });

  it('requires confirmation for dangerous operator-console actions and forwards runtime actions', async () => {
    const operations = new OperatorConsoleOperationsService({} as never, {} as never);

    await expect(operations.executeOperatorConsoleAction('group.newScope', { kind: 'TEAM', name: 'Ops' })).rejects.toMatchObject({
      statusCode: 409
    });

    const fetchMock = vi.fn(async (url: URL) => {
      const urlText = String(url);
      const payload = urlText.includes('/internal/runtime/status')
        ? { ok: true, botProfileId: 'docker-local' }
        : urlText.includes('/internal/admin/actions/group.attach')
          ? {
              ok: true,
              actionId: 'group.attach',
              result: { scopeId: 'scope-1', chatId: '120363427548927966@g.us', attached: true, participantCount: 2 }
            }
          : {
              ok: true,
              actionId: 'group.discover',
              result: [{ chatId: '123@g.us', displayName: 'Group' }]
            };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const runtimeOperations = new OperatorConsoleOperationsService(db as never, {
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', {})).resolves.toMatchObject({
      ok: true,
      result: [{ chatId: '123@g.us' }]
    });
    await expect(runtimeOperations.executeOperatorConsoleAction('group.attach', {
      scopeId: 'scope-1',
      chatId: '120363427548927966@g.us',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { attached: true, participantCount: 2 }
    });
    expect(fetchMock).toHaveBeenNthCalledWith(1, new URL('http://localhost:3000/internal/runtime/status'), expect.objectContaining({
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL('http://localhost:3000/internal/admin/actions/group.discover'), expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(4, new URL('http://localhost:3000/internal/admin/actions/group.attach'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        scopeId: 'scope-1',
        chatId: '120363427548927966@g.us',
        confirm: true
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
  });

  it('routes runtime actions to the selected bot profile bridge', async () => {
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? { ok: true, botProfileId: 'bot-a' }
        : { ok: true, actionId: 'whatsapp.pairing.request', result: { requested: true } }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const runtimeOperations = new OperatorConsoleOperationsService(db as never, {
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        botProfileId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.pairing.request', { envFile: '.env.bot-a' }))
      .resolves.toMatchObject({
        ok: true,
        result: { requested: true }
      });

    expect(fetchMock).toHaveBeenNthCalledWith(1, new URL('http://host.docker.internal:3210/internal/runtime/status'), expect.objectContaining({
      headers: expect.objectContaining({ 'x-wa-bot-admin-token': 'bot-a-token' })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL('http://host.docker.internal:3210/internal/admin/actions/whatsapp.pairing.request'), expect.objectContaining({
      body: JSON.stringify({ envFile: '.env.bot-a' })
    }));
  });

  it('forwards chat archive replay through the runtime bridge with confirmation', async () => {
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? { ok: true, botProfileId: 'bot-a' }
        : {
            ok: true,
            actionId: 'chatArchive.replay',
            result: {
              summary: { chatCount: 1, fetched: 5, considered: 5, archived: 3, skipped: 2 },
              results: [{ chatId: '123@g.us', fetched: 5, considered: 5, archived: 3, skipped: 2, skippedReasons: {} }]
            }
          }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const runtimeOperations = new OperatorConsoleOperationsService(db as never, {
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        botProfileId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(runtimeOperations.chatArchiveReplay({
      chatIds: ['123@g.us'],
      confirm: true,
      limit: 25,
      envFile: '.env.bot-a'
    })).resolves.toMatchObject({
      ok: true,
      result: {
        summary: { chatCount: 1, archived: 3 }
      }
    });

    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL('http://host.docker.internal:3210/internal/admin/actions/chatArchive.replay'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatIds: ['123@g.us'],
        confirm: true,
        limit: 25,
        envFile: '.env.bot-a'
      })
    }));
  });

  it('reports actionable runtime bridge fetch failures', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const runtimeOperations = new OperatorConsoleOperationsService({} as never, {
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.session.unpair', { confirm: true }))
      .rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('Start or restart the selected bot profile')
      });
    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.session.unpair', { confirm: true }))
      .rejects.toMatchObject({
        message: expect.stringContaining('http://localhost:3000')
      });
  });
});

function consoleEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    OPERATOR_CONSOLE_HOST: '127.0.0.1',
    OPERATOR_CONSOLE_ADMIN_TOKEN: 'test-token',
    ...overrides
  } as NodeJS.ProcessEnv;
}

async function authenticatedHeaders(server: ReturnType<typeof createOperatorConsoleServer>): Promise<{ cookie: string }> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/v1/auth/session',
    payload: { token: 'test-token' }
  });
  const cookie = response.headers['set-cookie'];
  const rawCookie = Array.isArray(cookie) ? cookie[0] : cookie;
  return { cookie: String(rawCookie).split(';')[0] ?? '' };
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-operator-console-'));
  tempDirs.push(dir);
  return dir;
}

function controlCatalogDb() {
  return {
    pluginInstallation: {
      findMany: vi.fn(async () => [])
    }
  };
}

function writeLanguagePackSource(repoRoot: string, directory: string, manifest: {
  packId: string;
  version: string;
  locale: string;
  displayName: string;
  namespaces: string[];
}): void {
  const packDir = path.join(repoRoot, 'language-packs', directory);
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, 'language-pack.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const namespace of manifest.namespaces) {
    writeFileSync(path.join(packDir, `${namespace}.json`), JSON.stringify({
      'router.unknownCommand': 'Comando desconhecido.'
    }, null, 2), 'utf8');
  }
}

function migratedLanguageDb(input: {
  installedPacks?: unknown[] | undefined;
  preferences?: unknown[] | undefined;
} = {}) {
  const tableRows = [
    'GroupRegistry',
    'PluginInstance',
    'PluginInstallation',
    'PluginRegistrySource',
    'OutboxMessage',
    'AuditLog',
    'BotSetting',
    'LanguagePackInstallation',
    'WaMessageSearchDocument',
    'WaMessageMedia'
  ].map((table_name) => ({ table_name }));
  return {
    $queryRaw: vi.fn(async () => tableRows),
    languagePackInstallation: {
      findMany: vi.fn(async () => input.installedPacks ?? [])
    },
    localePreference: {
      findMany: vi.fn(async () => input.preferences ?? [])
    }
  };
}

function appConfig(input: { BOT_PROFILE_ID: string; PLUGIN_DATABASE_DIR?: string | undefined }) {
  return {
    BOT_PROFILE_ID: input.BOT_PROFILE_ID,
    PLUGIN_DATABASE_DIR: input.PLUGIN_DATABASE_DIR ?? makeTempDir(),
    APP_BASE_URL: 'http://localhost:3000',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    SECRET_PROVIDER: 'local',
    SECRET_ENCRYPTION_KEY: 'dev-only-change-me-secret-key-material'
  } as never;
}

function remoteAccessDb() {
  const rows = new Map<string, { valueJson: unknown; updatedAt: Date }>();
  return {
    rows,
    botSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => rows.get(where.key) ?? null),
      upsert: vi.fn(async (input: {
        where: { key: string };
        create: { key: string; valueJson: unknown };
        update: { valueJson: unknown };
      }) => {
        const row = { valueJson: input.update.valueJson ?? input.create.valueJson, updatedAt: new Date() };
        rows.set(input.where.key, row);
        return row;
      })
    }
  };
}
