import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertAllowedBind, loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorConsoleOperationsService, runtimeBridgeErrorMessage } from '../src/platform/operatorConsole/operationsService';
import { OperatorConsoleProfileService } from '../src/platform/operatorConsole/profileService';
import { setOperatorConsoleBootServiceEnabled } from '../src/platform/operatorConsole/bootService';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import { whatsappSessionLocalAuthPath, loadProfileSettings, normalizeCreateProfileInput } from '../src/platform/operatorConsole/envFile';
import { AccountManager } from '../src/platform/governance/accounts/accountManager';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import { OwnerManager } from '../src/platform/governance/owners/ownerManager';
import {
  DEFAULT_EVENT_CALENDAR_HINT_TEMPLATE,
  DEFAULT_EVENT_WEATHER_TEMPLATE,
  parseEventsConfig
} from '../src/plugins/official/community-events/config';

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

    expect(url.pathname).toBe('/login');
    expect(token).toBeTruthy();
    expect(token).not.toBe('configured-secret');
    expect(() => auth.createSession(token ?? '')).not.toThrow();
    expect(() => auth.createSession('configured-secret')).not.toThrow();
  });

  it('accepts simple text login requests for the operator-console session', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: {
        ...consoleEnv(),
        OPERATOR_CONSOLE_PUBLIC_ORIGIN: 'https://wa-bot-operator-console.example.ts.net',
        OPERATOR_CONSOLE_ALLOWED_ORIGINS: 'https://wa-bot-operator-console.example.ts.net'
      }
    });
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      headers: {
        'content-type': 'text/plain',
        origin: 'https://wa-bot-operator-console.example.ts.net'
      },
      payload: JSON.stringify({ token: 'test-token' })
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(String(response.headers['set-cookie'])).toContain('operator_console_session=');
    expect(String(response.headers['set-cookie'])).toContain('Secure');
  });

  it('uses runtime bridge message details ahead of generic HTTP errors', () => {
    expect(runtimeBridgeErrorMessage({
      statusCode: 404,
      error: 'Not Found',
      message: 'Unknown runtime admin action: official.community-events.adopt'
    })).toBe('Unknown runtime admin action: official.community-events.adopt');
  });

  it('builds a manifest from registered modules', () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const manifest = registry.manifest(config);

    expect(manifest.remote.mode).toBe('private');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).toEqual([
      'overview',
      'database',
      'operator-console-settings',
      'platform-remote-access',
      'platform-language',
      'model-providers',
      'chat-archive',
      'secret-resolution',
      'app-bootstrap',
      'database-settings',
      'container-runtime',
      'groups',
      'whatsapp-sessions',
      'bot-profiles',
      'whatsapp-web',
      'scopes',
      'runtime-policy',
      'access-permissions',
      'plugin-catalog',
      'plugin-sideload',
      'audit-ops',
      'command-parity',
      'advanced-catalog',
      'developer-actions'
    ]);
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('platform-settings');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'plugin-catalog')).toMatchObject({
      title: 'WABS',
      description: 'WhatsApp Bot Store. Discover, inspect, install, update, and manage plugin registry sources.',
      apiPath: '/api/v1/plugin-store',
      path: '/bot/plugins/wabs',
      navGroup: { label: 'Bot' },
      navSection: { label: 'Plugins' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('plugin-management');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'operator-console-settings')).toMatchObject({
      title: 'Operator Console Settings',
      apiPath: '/api/v1/operator-console/controls',
      renderer: 'controls',
      path: '/runtime/console',
      navGroup: { label: 'Runtime' },
      controlFilter: {
        sections: ['Operator Console Settings'],
        ids: ['botSetting.operatorConsole.startOnBoot']
      }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'platform-remote-access')).toMatchObject({
      title: 'Remote Access',
      renderer: 'remoteAccess',
      navParentId: 'operator-console-settings',
      navGroup: { label: 'Runtime' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'platform-language')).toMatchObject({
      title: 'Language',
      renderer: 'language'
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'model-providers')).toMatchObject({
      title: 'Model Providers',
      apiPath: '/api/v1/operator-console/controls',
      renderer: 'controls',
      path: '/runtime/model-providers',
      navGroup: { label: 'Runtime' },
      controlFilter: { domains: ['model-providers'] }
    });
    expect(manifest.modules.flatMap((module) => module.pages).filter((page) => page.navGroup?.label === 'Runtime').map((page) => page.title)).toEqual([
      'Database',
      'Operator Console Settings',
      'Remote Access',
      'Language',
      'Model Providers',
      'Secret Resolution',
      'App Bootstrap',
      'Database Settings',
      'Container Runtime',
      'Runtime Policy'
    ]);
    expect(manifest.modules.flatMap((module) => module.pages).filter((page) => page.navGroup?.label === 'WhatsApp').map((page) => page.title)).toEqual(expect.arrayContaining([
      'WhatsApp Accounts',
      'Groups & Communities',
      'Chat Archive'
    ]));
    expect(manifest.modules.find((module) => module.id === 'container-runtime')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'compose.bot.start', runtime: 'docker-compose' }),
      expect.objectContaining({ id: 'compose.bot.stop', runtime: 'docker-compose' }),
      expect.objectContaining({ id: 'compose.bot.restart', runtime: 'docker-compose', dangerous: true })
    ]));
    expect(manifest.modules.find((module) => module.id === 'platform-settings')?.actions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'chatArchive.replay' })
    ]));
    expect(manifest.modules.find((module) => module.id === 'platform-settings')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'chatArchive.replayNow',
        title: 'Fetch history',
        domain: 'chat-archive',
        runtime: 'bot',
        dangerous: true
      })
    ]));
    expect(manifest.modules.find((module) => module.id === 'plugins')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'official.send-group-history.ensureArchivePolicy',
        title: 'Ensure archive policy',
        domain: 'official-plugin-settings',
        runtime: 'operator-console'
      })
    ]));
    const scopesModule = manifest.modules.find((module) => module.id === 'scopes');
    expect(scopesModule).toBeTruthy();
    const groupsModule = manifest.modules.find((module) => module.id === 'groups');
    expect(groupsModule?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'group.communityInherit', runtime: 'bot', dangerous: true }),
      expect.objectContaining({ id: 'group.communityMap', runtime: 'bot', dangerous: true })
    ]));
    expect(scopesModule?.actions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'official.community-permanent-member-tag.applyScope' })
    ]));
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'whatsapp-sessions')).toMatchObject({
      title: 'WhatsApp Accounts',
      apiPath: '/api/v1/profiles',
      renderer: 'whatsAppSessionsProfiles',
      rendererOptions: { mode: 'sessions' },
      path: '/whatsapp/sessions',
      navGroup: { label: 'WhatsApp' },
      refreshIntervalMs: 5000
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'bot-profiles')).toMatchObject({
      title: 'Bot Presets',
      apiPath: '/api/v1/profiles',
      renderer: 'whatsAppSessionsProfiles',
      rendererOptions: { mode: 'profiles' },
      path: '/bot/profiles',
      navGroup: { label: 'Bot' },
      refreshIntervalMs: 5000
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'groups')).toMatchObject({
      title: 'Groups & Communities',
      apiPath: '/api/v1/groups/tree',
      renderer: 'groups',
      refreshIntervalMs: 15000
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'plugin-sideload')).toMatchObject({
      title: 'Plugin Sideload',
      path: '/bot/plugins/sideload',
      renderer: 'pluginSideload',
      navSection: { label: 'Plugins' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'developer-actions')).toMatchObject({
      title: 'Action Runner',
      path: '/bot/developer/actions',
      renderer: 'developerActions',
      navSection: { label: 'Developer Tools' }
    });
    expect(manifest.modules.find((module) => module.id === 'whatsapp-sessions-profiles')?.actions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'whatsapp.pairing.request' }),
      expect.objectContaining({ id: 'whatsapp.session.unpair' })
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
    const groupActions = manifest.modules.find((module) => module.id === 'groups')?.actions ?? [];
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
      })
    ]));
    expect(manifest.modules.find((module) => module.id === 'plugins')?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'plugin.enable',
        commands: ['/plugin enable'],
        status: 'implemented'
      })
    ]));
    expect(manifest.modules.find((module) => module.id === 'access-permissions')?.actions).toEqual(expect.arrayContaining([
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
        expect.objectContaining({ id: 'whatsapp-sessions-profiles' })
      ])
    });
    expect(response.json().modules.map((module: { id: string }) => module.id)).toEqual(expect.arrayContaining([
      'container-runtime',
      'audit-ops',
      'command-parity',
      'advanced-catalog'
    ]));
  });

  it('marks API responses when the frontend build header is stale', async () => {
    const repoRoot = makeTempDir();
    const clientRoot = path.join(repoRoot, 'dist', 'operator-console-client');
    mkdirSync(clientRoot, { recursive: true });
    writeFileSync(path.join(clientRoot, 'operator-console-build.json'), JSON.stringify({ buildId: 'current-build' }), 'utf8');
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

    const current = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: { 'x-operator-console-frontend-build-id': 'current-build' }
    });
    const stale = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: { 'x-operator-console-frontend-build-id': 'old-build' }
    });
    await server.close();

    expect(current.statusCode).toBe(200);
    expect(current.headers['x-operator-console-served-frontend-build-id']).toBe('current-build');
    expect(current.headers['x-operator-console-frontend-stale']).toBeUndefined();
    expect(current.json().frontend).toEqual({ buildId: 'current-build', stale: false });
    expect(stale.statusCode).toBe(200);
    expect(stale.headers['x-operator-console-served-frontend-build-id']).toBe('current-build');
    expect(stale.headers['x-operator-console-frontend-stale']).toBe('true');
    expect(stale.json().frontend).toEqual({ buildId: 'current-build', stale: true });
  });

  it('hydrates installed plugin pages only through the authenticated private manifest', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const pluginModule = {
      id: 'plugin:vendor.plugin',
      title: 'Vendor Plugin',
      description: 'Plugin-owned console pages.',
      navOrder: 95,
      permissions: ['operator_console.read'],
      pages: [{
        id: 'vendor.plugin.status',
        title: 'Plugin Status',
        navLabel: 'Status',
        description: 'Read-only plugin status.',
        path: '/bot/plugins/vendor.plugin/status',
        apiPath: '/api/v1/plugins/vendor.plugin/status',
        renderer: 'workbench' as const,
        rendererOptions: { sections: [{ kind: 'resource', title: 'Status' }] },
        order: 10,
        navGroup: { id: 'bot', label: 'Bot', order: 30, icon: 'bot' as const },
        navSection: { id: 'plugins', label: 'Plugins', order: 50, icon: 'plugins' as const },
        mutation: 'none' as const
      }]
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never),
      pluginPages: { moduleManifests: vi.fn(async () => [pluginModule]) }
    });

    const publicManifest = await server.inject({ method: 'GET', url: '/api/v1/operator-console/manifest' });
    const unauthenticatedPrivateManifest = await server.inject({ method: 'GET', url: '/api/v1/operator-console/private-manifest' });
    const privateManifest = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/private-manifest',
      headers: await authenticatedHeaders(server)
    });
    await server.close();

    expect(publicManifest.statusCode).toBe(200);
    expect(publicManifest.json().modules.map((module: { id: string }) => module.id)).not.toContain('plugin:vendor.plugin');
    expect(unauthenticatedPrivateManifest.statusCode).toBe(401);
    expect(privateManifest.statusCode).toBe(200);
    expect(privateManifest.json().modules).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'plugin:vendor.plugin',
        pages: [expect.objectContaining({ id: 'vendor.plugin.status', renderer: 'workbench' })]
      })
    ]));
  });

  it('serves overview metric cards from the backend contract', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      overview: vi.fn(async () => ({
        generatedAt: '2026-06-30T00:00:00.000Z',
        metrics: [],
        database: { ok: true, connected: true, migrated: true },
        bots: { total: 0, running: 0, linked: 0, whatsappRuntimeEnabled: 0 },
        profiles: { total: 0, running: 0, whatsappRuntimeEnabled: 0 },
        groups: { total: 3, byEnrollmentStatus: {}, byManagementMode: {} },
        plugins: { installed: 2, installationRows: 5, enabledInstances: 4, trust: {} },
        outbox: { byStatus: {} },
        recentAuditCount: 7
      }))
    };
    const profiles = {
      launcherState: vi.fn(async () => ({
        sessions: [
          { whatsAppSessionId: 'account-a', whatsAppSessionWid: '111@c.us' },
          { whatsAppSessionId: 'account-b', whatsAppSessionWid: null }
        ],
        profiles: [
          { whatsAppSessionId: 'account-a', bot: { running: true }, settings: { enableWhatsappRuntime: true } },
          { whatsAppSessionId: 'account-a', bot: { running: true }, settings: { enableWhatsappRuntime: true } },
          { whatsAppSessionId: 'account-b', bot: { running: false }, settings: { enableWhatsappRuntime: false } }
        ]
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: profiles as never,
      operations: operations as never
    });

    const response = await server.inject({ method: 'GET', url: '/api/v1/overview', headers: await authenticatedHeaders(server) });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      bots: {
        total: 2,
        running: 1,
        linked: 1
      },
      profiles: {
        total: 3,
        running: 2
      },
      metrics: [
        { id: 'bots-running', label: 'Bots Running', value: 1, detail: '2 WhatsApp accounts, 3 bots' },
        { id: 'groups', label: 'Groups', value: 3 },
        { id: 'installed-plugins', label: 'Installed Plugins', value: 2, detail: '4 enabled scope instances, 5 install rows' },
        { id: 'recent-audit', label: 'Recent Audit', value: 7 }
      ]
    });
    expect(operations.overview).toHaveBeenCalledOnce();
    expect(profiles.launcherState).toHaveBeenCalledOnce();
  });

  it('serves the built React shell for login and app routes', async () => {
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

    const loginResponse = await server.inject({ method: 'GET', url: '/login' });
    const shellResponse = await server.inject({ method: 'GET', url: '/' });
    await server.close();

    expect(loginResponse.statusCode).toBe(200);
    expect(loginResponse.body).toContain('id="root"');
    expect(loginResponse.body).toContain('/assets/');
    expect(shellResponse.statusCode).toBe(200);
    expect(shellResponse.body).toBe(loginResponse.body);
    expect(shellResponse.body).not.toContain('/login.js');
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
      controlCatalog: new ControlCatalogService(config, controlCatalogDb({ installedPluginIds: ['official.community-events'] }) as never)
    });

    const headers = await authenticatedHeaders(server);
    const [catalog, search] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/operator-console/catalog', headers }),
      server.inject({ method: 'GET', url: '/api/v1/operator-console/catalog/search?q=compose', headers })
    ]);
    await server.close();

    expect(catalog.statusCode).toBe(200);
    const catalogBody = catalog.json();
    const controls = catalogBody.controls as Array<{ id: string; schema?: unknown; ui?: unknown }>;
    expect(controls.find((control) => control.id === 'bootstrap.DATABASE_URL')).toBeTruthy();
    expect(controls.find((control) => control.id === 'plugin.official.community-events.timezone')).toMatchObject({
      schema: { type: 'string', format: 'timezone' },
      ui: { widget: 'select' }
    });
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.openai.apiKey')).toBeTruthy();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.anthropic.apiKey')).toBeTruthy();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.google.apiKey')).toBeTruthy();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.openrouter.apiKey')).toBeTruthy();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.ollama.apiKey')).toBeTruthy();
    expect(catalogBody.actions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'compose.bot.restart' })]));
    expect(search.statusCode).toBe(200);
    expect(search.json().actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'compose.bot.restart' })
    ]));
  });

  it('validates timezone formatted controls', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const service = new ControlCatalogService(config, controlCatalogDb({ installedPluginIds: ['official.community-events'] }) as never);

    await expect(service.patchControl('plugin.official.community-events.timezone', {
      value: 'Not/A_Timezone',
      scopeId: 'scope-1',
      runtimeBindingId: 'runtime-1'
    })).rejects.toThrow('Timezone must be a valid IANA timezone.');
  });

  it('applies the host boot service when the operator-console start-on-boot control is patched', async () => {
    const repoRoot = makeTempDir();
    vi.stubEnv('BOT_ENV_FILE', '.env');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const rows = new Map<string, { valueJson: unknown; updatedAt: Date }>();
    const db = {
      pluginInstallation: {
        findMany: vi.fn(async () => [])
      },
      botSetting: {
        findUnique: vi.fn(async ({ where }: { where: { key: string } }) => rows.get(where.key) ?? null),
        upsert: vi.fn(async (input: {
          where: { key: string };
          create: { key: string; valueJson: unknown };
          update: { valueJson: unknown };
        }) => {
          const row = { valueJson: input.update.valueJson ?? input.create.valueJson, updatedAt: new Date('2026-07-01T00:00:00.000Z') };
          rows.set(input.where.key, row);
          return row;
        }),
        deleteMany: vi.fn(async ({ where }: { where: { key: string } }) => {
          rows.delete(where.key);
          return { count: 1 };
        })
      }
    };
    const setBootServiceEnabled = vi.fn(() => ({
      serviceName: 'wa-bot-operator-console-default.service',
      unitPath: path.join(repoRoot, 'user.service'),
      warnings: []
    }));
    const service = new ControlCatalogService(config, db as never, undefined, { setBootServiceEnabled });

    const disabled = await service.patchControl('botSetting.operatorConsole.startOnBoot', { value: false });
    const enabled = await service.patchControl('botSetting.operatorConsole.startOnBoot', { value: true });

    expect(disabled.effectiveValue).toBe(false);
    expect(enabled.effectiveValue).toBe(true);
    expect(setBootServiceEnabled).toHaveBeenNthCalledWith(1, {
      repoRoot,
      envFile: '.env',
      enabled: false
    });
    expect(setBootServiceEnabled).toHaveBeenNthCalledWith(2, {
      repoRoot,
      envFile: '.env',
      enabled: true
    });
    expect(rows.get('operatorConsole.startOnBoot')?.valueJson).toBe(true);
  });

  it('populates newcomer guide command dynamic options from command inventory', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const db = {
      pluginInstallation: {
        findMany: vi.fn(async () => [])
      },
      runtimeBinding: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          whatsAppSessionId: 'session-1',
          botProfileId: 'bot-1',
          envFile: '.env.bot-1',
          appPort: 3000,
          appBaseUrl: 'http://localhost:3000'
        }))
      },
      scope: {
        findFirst: vi.fn(async () => ({ id: 'scope-1' }))
      },
      pluginInstance: {
        findUnique: vi.fn(async () => ({
          configJson: {},
          enabled: true,
          updatedAt: new Date('2026-07-01T00:00:00.000Z')
        }))
      }
    };
    const service = new ControlCatalogService(config, db as never);

    const control = await service.controlValue('plugin.official.onboarding-rules.newcomerGuide.includeCommands', {
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1'
    });

    expect(control.dynamicOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: '/welcome status', label: '/welcome status' }),
      expect.objectContaining({ value: '/whoami', label: '/whoami' })
    ]));
    expect(control.dynamicOptions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ value: '/om accept' })
    ]));
  });

  it('registers official events profile permissions when event profile config is patched', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    let pluginInstance: unknown;
    const permissionUpsert = vi.fn(async () => ({}));
    const db = {
      pluginInstallation: {
        findMany: vi.fn(async () => [{
          pluginId: 'official.community-events',
          status: 'INSTALLED',
          installedAt: new Date('2026-07-01T00:00:00.000Z')
        }])
      },
      runtimeBinding: {
        findUnique: vi.fn(async () => ({
          id: 'runtime-1',
          whatsAppSessionId: 'session-1',
          botProfileId: 'bot-profile-1',
          envFile: null,
          appPort: null,
          appBaseUrl: null
        }))
      },
      scope: {
        findFirst: vi.fn(async () => ({ id: 'scope-1' }))
      },
      pluginInstance: {
        findUnique: vi.fn(async () => pluginInstance),
        upsert: vi.fn(async (input) => {
          pluginInstance = {
            configJson: input.create.configJson,
            enabled: input.create.enabled,
            updatedAt: new Date('2026-07-01T00:00:00.000Z')
          };
          return pluginInstance;
        })
      },
      permission: {
        upsert: permissionUpsert
      }
    };
    const service = new ControlCatalogService(config, db as never);
    const eventProfiles = [{
      id: 'night-climb',
      label: 'Night Climb',
      permissionSuffix: 'night-climb',
      allowScopeMemberCreation: false,
      announcementGroupWid: '',
      optionalPromptSuffix: '',
      startsAtDateQuestionKey: 'startDate',
      startsAtTimeQuestionKey: 'startTime',
      questions: [
        { key: 'startDate', prompt: 'Date', type: 'date', required: true, choices: [] },
        { key: 'startTime', prompt: 'Time', type: 'time', required: true, choices: [] },
        { key: 'place', prompt: 'Where', type: 'text', required: true, choices: [] }
      ],
      poll: {
        titleTemplate: '{profileLabel} {place} {weekday}',
        responseClasses: [{ id: 'going', label: 'Going', includeInEventGroup: true, includeInAttendanceCount: true }],
        options: [{ id: 'going', label: 'Going', responseClassId: 'going' }],
        allowMultipleAnswers: false,
        closeOffsetHoursBeforeStart: 8
      },
      group: {
        titleTemplate: '{profileLabel} {weekday}',
        cleanupOffsetHoursAfterStart: 48
      },
      unplanned: {
        announcementTemplate: '{creatorDisplayName} created {groupDisplayName}. Tap this link to join: {groupJoinUrl}',
        sendForPlannedEvents: false
      },
      calendar: {
        calendarId: 'events',
        durationMinutes: 120,
        locationQuestionKey: 'place'
      }
    }];

    const response = await service.patchControl('plugin.official.community-events.eventProfiles', {
      value: eventProfiles,
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1'
    });

    const expectedProfile = eventProfiles[0]!;
    expect(response.effectiveValue).toEqual([{
      ...expectedProfile,
      calendar: {
        ...expectedProfile.calendar,
        hint: {
          sendOnPollPublished: false,
          sendOnUnplannedCreated: false,
          template: DEFAULT_EVENT_CALENDAR_HINT_TEMPLATE
        }
      },
      weather: {
        enabled: false,
        sendAtLocalTime: '07:00',
        locationSource: 'weather-scope',
        location: {
          label: '',
          timezone: ''
        },
        metrics: {
          temperature: true,
          precipitation: true,
          wind: true,
          weatherCode: true
        },
        template: DEFAULT_EVENT_WEATHER_TEMPLATE
      }
    }]);
    expect(permissionUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: 'events.create.night-climb' },
      create: expect.objectContaining({ action: 'events.create.night-climb' })
    }));
    expect(db.pluginInstance.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        configJson: expect.objectContaining({
          eventProfiles: [expect.objectContaining({ permissionSuffix: 'night-climb' })]
        })
      })
    }));
  });

  it('serves container runtime action ownership from runtime metadata', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const runtimeState = {
      runtime: 'docker-compose',
      platformActions: ['compose.logs'],
      actions: ['compose.logs', 'compose.bot.start'],
      services: [
        { service: 'bot', actions: ['compose.bot.start'] },
        { service: 'worker', actions: [] }
      ],
      volumes: []
    };
    const profiles = {
      containerRuntimeState: vi.fn(async () => runtimeState)
    };
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: profiles as never,
      operations: {} as never
    });

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/container-runtime',
      headers: await authenticatedHeaders(server)
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      platformActions: ['compose.logs'],
      services: [
        expect.objectContaining({ service: 'bot', actions: ['compose.bot.start'] }),
        expect.objectContaining({ service: 'worker', actions: [] })
      ]
    });
    expect(profiles.containerRuntimeState).toHaveBeenCalledOnce();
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
          runtime: 'hybrid',
          transport: hybridFeatureTransportStatus(),
          whatsAppSessionId: 'wa-account',
          runtimeBindingId: envFile === '.env.bot-a' ? 'binding-a' : 'binding-local',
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
      server.inject({ method: 'GET', url: '/api/v1/whatsapp-sessions/connection', headers }),
      server.inject({ method: 'GET', url: '/api/v1/profiles/.env.bot-a/whatsapp-connection', headers })
    ]);
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(instanceResponse.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({
      runtimeStatus: {
        runtime: 'hybrid',
        transport: {
          fallbackActive: false,
          activeProviderId: 'whatsmeow'
        },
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

  it('requests transport pairing codes through the selected profile runtime bridge', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const profiles = {
      profileState: vi.fn(async (envFile: string) => ({
        envFile,
        runtimeBindingId: 'binding-a'
      }))
    };
    const operations = {
      executeOperatorConsoleAction: vi.fn(async (actionId: string, body: unknown) => ({ ok: true, actionId, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: profiles as never,
      operations: operations as never
    });

    const headers = await authenticatedHeaders(server);
    const [whatsmeowResponse, webResponse, qrResponse] = await Promise.all([
      server.inject({
        method: 'POST',
        url: '/api/v1/profiles/.env.bot-a/transport/whatsmeow/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 111' }
      }),
      server.inject({
        method: 'POST',
        url: '/api/v1/profiles/.env.bot-a/transport/web/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 222' }
      }),
      server.inject({
        method: 'POST',
        url: '/api/v1/profiles/.env.bot-a/transport/web/qr',
        headers
      })
    ]);
    await server.close();

    expect(whatsmeowResponse.statusCode).toBe(200);
    expect(webResponse.statusCode).toBe(200);
    expect(qrResponse.statusCode).toBe(200);
    expect(operations.executeOperatorConsoleAction).toHaveBeenCalledWith('whatsapp.transport.pairing.request', {
      providerId: 'whatsmeow',
      phoneNumber: '+351 999 000 111',
      runtimeBindingId: 'binding-a'
    });
    expect(operations.executeOperatorConsoleAction).toHaveBeenCalledWith('whatsapp.transport.pairing.request', {
      providerId: 'web',
      phoneNumber: '+351 999 000 222',
      runtimeBindingId: 'binding-a'
    });
    expect(operations.executeOperatorConsoleAction).toHaveBeenCalledWith('whatsapp.transport.qr.start', {
      providerId: 'web',
      runtimeBindingId: 'binding-a'
    });
  });

  it('serves chat archive HTML view inline and downloads as attachments', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      chatArchiveExport: vi.fn(async (query: Record<string, string | undefined>) => ({
        filename: 'archive.html',
        mimeType: 'text/html; charset=utf-8',
        buffer: Buffer.from('<html><body>archive</body></html>'),
        disposition: query.disposition === 'inline' ? 'inline' : 'attachment'
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: {} as never,
      operations: operations as never
    });

    const headers = await authenticatedHeaders(server);
    const [view, download] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/chat/archive-export?chatId=123@g.us&format=html&disposition=inline', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive-export?chatId=123@g.us&format=html', headers })
    ]);
    await server.close();

    expect(view.statusCode).toBe(200);
    expect(view.headers['content-disposition']).toBe('inline; filename="archive.html"');
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-disposition']).toBe('attachment; filename="archive.html"');
    expect(operations.chatArchiveExport).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'inline' }));
  });

  it('serves non-empty static operator-console assets', async () => {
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

    const html = await server.inject({ method: 'GET', url: '/' });
    const jsAsset = html.body.match(/src="([^"]+\.js)"/)?.[1];
    const cssAsset = html.body.match(/href="([^"]+\.css)"/)?.[1];
    expect(jsAsset).toBeTruthy();
    expect(cssAsset).toBeTruthy();
    const [js, css, routeFallback] = await Promise.all([
      server.inject({ method: 'GET', url: jsAsset ?? '/missing.js' }),
      server.inject({ method: 'GET', url: cssAsset ?? '/missing.css' }),
      server.inject({ method: 'GET', url: '/bot/plugins/wabs' })
    ]);
    await server.close();

    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('<div id="root">');
    expect(html.body).toContain('/assets/');
    expect(html.headers['cache-control']).toBe('no-store');
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('/api/v1/operator-console/manifest');
    expect(js.headers['cache-control']).toBe('no-store');
    expect(css.statusCode).toBe(200);
    expect(css.body).toContain('.operator-sider');
    expect(routeFallback.statusCode).toBe(200);
    expect(routeFallback.body).toBe(html.body);
  });

  it('renders session-owned WhatsApp linking and session forget controls', () => {
    const app = operatorClientSource();

    expect(app).toContain('ProfilesPage');
    expect(app).toContain("usePageData<LauncherState>('/api/v1/profiles'");
    expect(app).toContain('/api/v1/whatsapp-sessions/link');
    expect(app).toContain('/pairing-code');
    expect(app).toContain("method: 'DELETE'");
    expect(app).toContain('Link WhatsApp Account');
    expect(app).toContain('Create Bot Preset');
    expect(app).toContain('/api/v1/profiles/templates');
    expect(app).toContain('Bot Presets');
    expect(app).toContain('WorkbenchLayout');
    expect(app).toContain('EntityWorkspace');
    expect(app).toContain('function BotProfileWorkspace');
    expect(app).toContain('function SessionWorkspace');
    expect(app).not.toContain('function BotProfileDrawer');
    expect(app).not.toContain('function AccountDrawer');
    expect(app).toContain('function useOptionalPageData');
    expect(app).toContain('lastPathRef');
    expect(app).toContain('loading || pathChanged');
    expect(app).toContain('setData(null);');
    expect(app).not.toContain("path ?? '/api/v1/health'");
    expect(app).toContain('Bot Presets');
    expect(app).toContain('Bot Container');
    expect(app).toContain('SelectedProfileLinkPanel');
    expect(app).toContain('Primary transport degraded');
    expect(app).toContain('Transport mode');
    expect(app).toContain('PrimaryWhatsAppLinkPanel');
    expect(app).toContain('WebFeatureProviderPanel');
    expect(app).toContain('${providerLabel} Feature Provider');
    expect(app).toContain('Runtime bridge');
    expect(app).toContain('PairingCodeRequestForm');
    expect(app).toContain('/transport/${encodeURIComponent(providerId)}/pairing-code');
    expect(app).toContain('/transport/${encodeURIComponent(providerId)}/qr');
    expect(app).not.toContain('Runtime QR Code');
    expect(app).not.toContain('providerSupportsPairingCode');
    expect(app).not.toContain('PairingCodeRequestPanel');
    expect(app).not.toContain("label: 'Bot Settings'");
    expect(app).toContain('Start bot');
    expect(app).toContain("/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/${action}");
    expect(app).toContain("void requestRuntimeAction('start')");
    expect(app).toContain('Attached Bots');
    expect(app).toContain('Available WhatsApp Accounts');
    expect(app).toContain('Save preset config');
    expect(app).toContain('Attach Bot');
    expect(app).toContain('/api/v1/profiles/templates/${encodeURIComponent(props.detail.profile.botProfileId)}/config');
    expect(app).toContain('stopRunningRuntime: profile.bot.running');
    expect(app).toContain('Create Bot Preset');
    expect(app).toContain('Attach existing WhatsApp accounts');
    expect(app).toContain('Unbind and delete preset');
    expect(app).toContain('Unbind bots and delete preset');
    expect(app).toContain('Attach Preset');
    expect(app).toContain('Bot preset');
    expect(app).toContain('WhatsApp Link');
    expect(app).toContain('Bot name');
    expect(app).toContain('ActiveLinkingPanel');
    expect(app).not.toContain('ProviderLinkCredentialPanel');
    expect(app).toContain('providerLinkRows');
    expect(app).toContain('runtimeConnection.data?.runtimeStatus?.transport');
    expect(app).toContain('live runtime provider is connected');
    expect(app).toContain("status: savedAuthIdle ? 'on_demand'");
    expect(app).toContain("provider.role === 'feature' && runtimeProvider.state === 'idle' && hasSavedAuth");
    expect(app).toContain("return 'on demand';");
    expect(app).toContain("`secondary (${provider.kind})`");
    expect(app).toContain("'ready (on demand)'");
    expect(app).toContain('linkProviders={providers}');
    expect(app).toContain("const linkedOnDemand = component.state === 'idle' && Boolean(props.linkProvider?.linked);");
    expect(app).toContain("component.connected ? 'connected' : linkedOnDemand ? 'linked' : 'not linked'");
    expect(app).toContain('Cancel linking');
    expect(app).toContain('Set up {providerLabel}');
    expect(app).toContain('Stop ${botText} for ${action}?');
    expect(app).not.toContain('Stop bot and ${action}?');
    expect(app).toContain('stopRunningRuntime: true');
    expect(app).toContain('This account link is not running.');
    expect(app).toContain('Primary WhatsApp account is linked.');
    expect(app).not.toContain('Provider rows below show');
    expect(app).toContain('saved auth');
    expect(app).toContain('/providers/${providerId}');
    expect(app).toContain('No WhatsApp WID is bound, so deletion happens immediately.');
    expect(app).toContain('Provider Routing');
    expect(app).toContain('Primary socket provider');
    expect(app).toContain('Waiting for WhatsApp QR update');
    expect(app).not.toContain("data.account.wid ?? 'Unlinked'");
    expect(app).toContain('Request code');
    expect(app).toContain('Forget account');
    expect(app).toContain('Stop bots and forget account');
    expect(app).toContain('Forgetting this account will unlink WhatsApp first');
    expect(app).toContain('stopRunningRuntime: runtimeRunning');
    expect(app).toContain("setSessionWorkspaceTab('linking')");
    expect(app).not.toContain("setSessionWorkspaceTab('profiles')");
    expect(app).toContain('qr-canvas');
    expect(app).toContain('QR_QUIET_ZONE_MODULES');
    expect(app).toContain('Pairing code');
    expect(app).not.toContain('/unlink');
    expect(app).not.toContain('Create Bot Account');
    expect(app).not.toContain("void run('restart')");
    expect(app).not.toContain("void run('start')");
    expect(app).not.toContain("void run('stop')");
    expect(app).not.toContain('whatsapp.session.unpair');
    expect(app).not.toContain('Link method');
    expect(app).not.toContain("label: 'New profile'");
    expect(app).not.toContain('public/operator-console/app.js');
  });

  it('defaults bot profiles to manual operator-console boot start', () => {
    const settings = loadProfileSettings({}, path.join(makeTempDir(), '.env.missing'));
    const input = normalizeCreateProfileInput({
      whatsAppSessionId: 'account-a',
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
    expect(settings.waLinkMethod).toBe('qr');
    expect(input.settings.startOnOperatorConsoleBoot).toBe(false);
    expect(input.settings.waLinkMethod).toBe('qr');
    expect(input.waLocalAuthPath).toBe(whatsappSessionLocalAuthPath('account-a'));
    expect(explicit.settings.startOnOperatorConsoleBoot).toBe(true);
  });

  it('renders access permissions as Ant resource surfaces', () => {
    const app = operatorClientSource();
    const actions = readFileSync(path.resolve('src/platform/operatorConsole/actionDefinitions.ts'), 'utf8');

    expect(app).toContain('AccessPage');
    expect(app).toContain("usePageData<Record<string, unknown>>(props.page.apiPath");
    expect(app).toContain("key: 'roles'");
    expect(app).toContain("key: 'assignments'");
    expect(app).toContain("key: 'overrides'");
    expect(app).toContain('Known Accounts');
    expect(app).not.toContain('Raw Inventory');
    expect(app).not.toContain('<ActionRunner actions={props.actions}');
    expect(actions).toContain("id: 'subowner.list'");
    expect(actions).toContain("id: 'subowner.grant'");
    expect(actions).toContain("id: 'subowner.revoke'");
    expect(actions).toContain("id: 'account.setKnownType'");
    expect(actions).toContain("id: 'account.setAccessPlane'");
    expect(actions).toContain("id: 'account.setScopedRole'");
    expect(actions).not.toContain("id: 'owner.accept'");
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
      ...runtimeBindingDb(),
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, {} as never);

    await expect(operations.executeOperatorConsoleAction('account.list', { runtimeBindingId: 'docker-local' })).resolves.toMatchObject({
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
      runtimeBindingId: 'docker-local',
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
      ...runtimeBindingDb(),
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
      runtimeBindingId: 'docker-local',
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
      runtimeBindingId: 'docker-local',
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
      runtimeBindingId: 'docker-local',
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

  it('restores profile env files with live shared runtime infra instead of example placeholders', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env.docker.example'), [
      'DATABASE_URL=postgresql://wa_bot:wa_bot@wabp-whatsapp-bot-platform-postgres:5432/wa_bot?schema=public',
      'REDIS_URL=redis://wabp-whatsapp-bot-platform-redis:6379',
      'PIWIGO_WABP_NETWORK=wabp-integration',
      'WABP_BOT_NETWORK_ALIAS=wabp-whatsapp-bot-platform-bot',
      'WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres',
      'WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis',
      'PIWIGO_WABP_CONFIG_DIR=/absolute/path/to/piwigo/local/config',
      'BOT_INTERNAL_ADMIN_TOKEN_FILE=/run/piwigo-wabp/wabp-bot-admin-token.txt'
    ].join('\n'), 'utf8');
    vi.stubEnv('DATABASE_URL', 'postgresql://custom_user:custom_pass@postgres:5432/custom_db?schema=public');
    vi.stubEnv('REDIS_URL', 'redis://redis:6379/2');
    vi.stubEnv('PIWIGO_WABP_NETWORK', 'wabp-integration');
    vi.stubEnv('WABP_BOT_NETWORK_ALIAS', 'wabp-live-bot');
    vi.stubEnv('WABP_POSTGRES_NETWORK_ALIAS', 'wabp-live-postgres');
    vi.stubEnv('WABP_REDIS_NETWORK_ALIAS', 'wabp-live-redis');
    vi.stubEnv('PIWIGO_WABP_CONFIG_DIR', '/srv/piwigo/piwigo-data/piwigo/local/config');

    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const db = {
      runtimeBinding: {
        findMany: vi.fn(async () => [{
          id: 'binding-a',
          envFile: '.env.bot-a',
          botProfileId: 'profile-a',
          whatsAppSessionId: 'session-a',
          appPort: 3200,
          appBaseUrl: 'http://host.docker.internal:3200',
          whatsAppSession: {
            id: 'session-a',
            authStrategy: 'local',
            localAuthPath: ''
          }
        }])
      },
      botProfileConfig: {
        findUnique: vi.fn(async () => null)
      }
    };
    const profiles = new OperatorConsoleProfileService(config, { db: db as never });

    await expect(profiles.restoreMissingRuntimeBindingEnvFiles()).resolves.toBe(1);

    const envText = readFileSync(path.join(repoRoot, '.env.bot-a'), 'utf8');
    expect(envText).toContain('PIWIGO_WABP_CONFIG_DIR=/srv/piwigo/piwigo-data/piwigo/local/config');
    expect(envText).not.toContain('/absolute/path/to/piwigo/local/config');
    expect(envText).toContain('@wabp-live-postgres:5432/custom_db');
    expect(envText).toContain('REDIS_URL=redis://wabp-live-redis:6379/2');
    expect(envText).toContain('WABP_BOT_NETWORK_ALIAS=wabp-live-bot');
    expect(envText).toContain('WABP_POSTGRES_NETWORK_ALIAS=wabp-live-postgres');
    expect(envText).toContain('WABP_REDIS_NETWORK_ALIAS=wabp-live-redis');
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
      metrics: [],
      bots: {
        total: 0,
        running: 0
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

    await expect(operations.languagePackControlPanel({ runtimeBindingId: 'docker-local' })).resolves.toMatchObject({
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
    const calendarPath = path.join(repoRoot, 'bot-profile-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics');
    mkdirSync(path.dirname(calendarPath), { recursive: true });
    writeFileSync(calendarPath, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'utf8');
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      stat: 'ok',
      result: {
        scope_id: 'scope-1',
        calendar_id: 'events-published',
        label: 'Events Feed',
        download_url: 'https://receiver.example/events.ics',
        calendar_url: 'https://receiver.example/calendar',
        updated_on: '2026-07-12 12:00:00'
      }
    })));
    vi.stubGlobal('fetch', fetchMock);
    const eventsConfig = parseEventsConfig({ enabled: true, timezone: 'UTC' });
    const climbingProfile = eventsConfig.eventProfiles[0]!;
    const manager = {
      resolveConfig: vi.fn(async () => ({
        config: {
          ...eventsConfig,
          calendars: [{
            ...eventsConfig.calendars[0]!,
            subscriptionToken: 'calendar-token',
            publication: {
              enabled: true,
              endpointUrl: 'https://receiver.example/calendar/publish',
              secret: 'secret',
              secretFieldName: 'bot_secret',
              feedId: 'events-published',
              label: 'Events Feed'
            }
          }],
          eventProfiles: [climbingProfile]
        }
      })),
      configure: vi.fn(async () => undefined)
    };
    vi.spyOn(PluginStoreService.prototype, 'createPluginManager').mockResolvedValue(manager as never);
    const db = {
      runtimeBinding: {
        findUnique: vi.fn(async () => ({
          id: 'runtime-1',
          whatsAppSessionId: 'session-1',
          botProfileId: 'bot-profile-1',
          envFile: null
        }))
      },
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(
      db as never,
      appConfig({
        BOT_PROFILE_ID: 'operator-console',
        PLUGIN_DATABASE_DIR: repoRoot
      }),
      repoRoot,
      { publicOrigin: 'https://console.example.test' }
    );

    await expect(operations.eventsCalendarSubscriptionInfo({ scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' })).resolves.toMatchObject({
      calendarId: 'events',
      tokenConfigured: true,
      url: 'https://console.example.test/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
      exportStatus: {
        generatedEventCount: 0,
        icsFileUpdatedAt: expect.any(String)
      },
      publication: {
        enabled: true,
        configured: true
      }
    });
    await expect(operations.eventsCalendarSubscriptionDocument({ scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'calendar-token' }))
      .resolves.toMatchObject({ mimeType: 'text/calendar; charset=utf-8', body: expect.stringContaining('BEGIN:VCALENDAR') });
    await expect(operations.eventsCalendarSubscriptionDocument({ scopeId: 'scope-empty', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'calendar-token' }))
      .resolves.toMatchObject({ mimeType: 'text/calendar; charset=utf-8', body: expect.stringContaining('BEGIN:VCALENDAR') });
    expect(readFileSync(path.join(repoRoot, 'bot-profile-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-empty', 'events.ics'), 'utf8'))
      .toContain('END:VCALENDAR');
    await expect(operations.eventsCalendarSubscriptionDocument({ scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'wrong' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(operations.rotateEventsCalendarSubscriptionToken({ scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }))
      .resolves.toMatchObject({ tokenConfigured: true, url: expect.stringContaining('token=') });
    await expect(operations.publishEventsCalendar({ scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }))
      .resolves.toMatchObject({
        publication: {
          enabled: true,
          configured: true,
          endpointUrl: 'https://receiver.example/calendar/publish',
          feedId: 'events-published',
          label: 'Events Feed',
          downloadUrl: 'https://receiver.example/events.ics',
          calendarUrl: 'https://receiver.example/calendar',
          updatedAt: '2026-07-12 12:00:00'
        }
      });
    const publishInit = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const publishBody = publishInit?.body as URLSearchParams;
    expect(fetchMock).toHaveBeenCalledWith(
      'https://receiver.example/calendar/publish',
      expect.objectContaining({ method: 'POST' })
    );
    expect(publishBody.get('bot_secret')).toBe('secret');
    expect(publishBody.get('scope_id')).toBe('scope-1');
    expect(publishBody.get('calendar_id')).toBe('events-published');
    expect(publishBody.get('label')).toBe('Events Feed');
    expect(publishBody.get('ics_body')).toContain('BEGIN:VCALENDAR');
    expect(PluginStoreService.prototype.createPluginManager).toHaveBeenCalledWith(expect.objectContaining({
      runtimeBindingId: 'runtime-1',
      botProfileId: 'bot-profile-1'
    }));
    expect(manager.configure).toHaveBeenCalledWith('official.community-events', 'scope-1', expect.objectContaining({
      calendars: [expect.objectContaining({
        id: 'events',
        subscriptionToken: expect.any(String)
      })]
    }));
  });

  it('passes selected runtime context to official events calendar management routes', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const operations = {
      eventsCalendarSubscriptionInfo: vi.fn(async () => ({
        scopeId: 'scope-1',
        calendarId: 'events',
        enabled: true,
        tokenConfigured: true,
        url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token'
      })),
      rotateEventsCalendarSubscriptionToken: vi.fn(async () => ({
        scopeId: 'scope-1',
        calendarId: 'events',
        enabled: true,
        tokenConfigured: true,
        url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=next-token'
      })),
      publishEventsCalendar: vi.fn(async () => ({
        scopeId: 'scope-1',
        calendarId: 'events',
        enabled: true,
        tokenConfigured: true,
        url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
        publication: {
          enabled: true,
          configured: true,
          scopeId: 'scope-1',
          endpointUrl: 'https://receiver.example/calendar/publish',
          feedId: 'events',
          label: 'Events',
          downloadUrl: 'https://receiver.example/events.ics',
          calendarUrl: 'https://receiver.example/calendar',
          updatedAt: '2026-07-12 12:00:00',
          message: 'Calendar publication POST target is configured.',
          lastError: null
        }
      })),
      officialEventsProfileOptions: vi.fn(async () => ({
        scopeId: 'scope-1',
        runtimeBindingId: 'runtime-1',
        communityGroup: { value: 'community@g.us', label: 'Community', chatId: 'community@g.us' },
        announcementGroup: { value: 'announce@g.us', label: 'Announcements', chatId: 'announce@g.us' },
        childGroupOptions: [
          { value: 'announce@g.us', label: 'Announcements', chatId: 'announce@g.us' },
          { value: 'event-group@g.us', label: 'Bouldering Crew', chatId: 'event-group@g.us' }
        ],
        calendarOptions: [
          { value: 'events', label: 'Events / events', calendarId: 'events', enabled: true, directory: 'calendar', tokenConfigured: true }
        ],
        warnings: []
      })),
      officialEventsAdoptionOptions: vi.fn(async () => ({
        scopeId: 'scope-1',
        profileId: 'climbing',
        runtimeBindingId: 'runtime-1',
        announcementGroup: { value: 'announce@g.us', label: 'Announcements', chatId: 'announce@g.us' },
        pollOptions: [{ value: 'poll-1', label: 'Bouldering in Sintra', chatId: 'announce@g.us' }],
        groupOptions: [{ value: 'event-group@g.us', label: 'Bouldering Crew', chatId: 'event-group@g.us' }],
        warnings: []
      })),
      auditOperatorConsoleSystemAction: vi.fn(async () => undefined)
    };
    const calendarFunnelState = {
        mode: 'calendar-funnel',
        serviceName: 'tailscale-calendar-funnel',
        available: true,
        running: true,
        loggedIn: true,
        funnel: true,
        configuredNow: false,
        privateUrl: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
        publicUrl: 'https://wa-bot-calendar.example.ts.net/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
        publicOrigin: 'https://wa-bot-calendar.example.ts.net',
        path: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics',
        loginUrl: null,
        tailscaleIp: '100.64.0.10',
        dnsName: 'wa-bot-calendar.example.ts.net',
        message: 'Tailscale Funnel is active for this calendar feed.',
        lastError: null
      };
    const configuredFunnelState = {
      ...calendarFunnelState,
      configuredNow: true
    };
    const disabledFunnelState = {
      ...calendarFunnelState,
      funnel: false,
      configuredNow: false,
      publicUrl: null,
      publicOrigin: null,
      message: 'Tailscale Funnel is disabled for calendar feeds.'
    };
    const tailscale = {
      calendarFunnelState: vi.fn(async () => calendarFunnelState),
      ensureCalendarFunnel: vi.fn(async () => configuredFunnelState),
      disableCalendarFunnel: vi.fn(async () => disabledFunnelState)
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry,
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never,
      tailscale: tailscale as never
    });
    const headers = await authenticatedHeaders(server);

    const stateResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/calendar/scope-1/events?runtimeBindingId=runtime-1',
      headers
    });
    const rotateResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/calendar/scope-1/events/token?runtimeBindingId=runtime-1',
      headers
    });
    const configureFunnelResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/calendar/scope-1/events/funnel?runtimeBindingId=runtime-1',
      payload: { enabled: true },
      headers
    });
    const disableFunnelResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/calendar/scope-1/events/funnel?runtimeBindingId=runtime-1',
      payload: { enabled: false },
      headers
    });
    const publishResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/calendar/scope-1/events/publish?runtimeBindingId=runtime-1',
      headers
    });
    const profileOptionsResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/profiles/scope-1/options?runtimeBindingId=runtime-1',
      headers
    });
    const adoptionOptionsResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/adoptions/scope-1/options?runtimeBindingId=runtime-1&profileId=climbing',
      headers
    });
    await server.close();

    expect(stateResponse.statusCode).toBe(200);
    expect(rotateResponse.statusCode).toBe(200);
    expect(configureFunnelResponse.statusCode).toBe(200);
    expect(disableFunnelResponse.statusCode).toBe(200);
    expect(publishResponse.statusCode).toBe(200);
    expect(profileOptionsResponse.statusCode).toBe(200);
    expect(adoptionOptionsResponse.statusCode).toBe(200);
    expect(publishResponse.json()).toMatchObject({
      publication: {
        downloadUrl: 'https://receiver.example/events.ics',
        calendarUrl: 'https://receiver.example/calendar'
      }
    });
    expect(profileOptionsResponse.json()).toMatchObject({
      childGroupOptions: [
        { value: 'announce@g.us', label: 'Announcements' },
        { value: 'event-group@g.us', label: 'Bouldering Crew' }
      ]
    });
    expect(adoptionOptionsResponse.json()).toMatchObject({
      pollOptions: [{ value: 'poll-1', label: 'Bouldering in Sintra' }],
      groupOptions: [{ value: 'event-group@g.us', label: 'Bouldering Crew' }]
    });
    expect(stateResponse.json()).toMatchObject({
      publicUrl: 'https://wa-bot-calendar.example.ts.net/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
      calendarFunnel: {
        funnel: true,
        configuredNow: false,
        path: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics'
      }
    });
    expect(operations.eventsCalendarSubscriptionInfo).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(tailscale.calendarFunnelState).toHaveBeenCalledWith('/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token');
    expect(tailscale.ensureCalendarFunnel).toHaveBeenCalledWith('/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token');
    expect(tailscale.disableCalendarFunnel).toHaveBeenCalledWith('/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token');
    expect(operations.auditOperatorConsoleSystemAction).toHaveBeenCalledWith('official.community-events.calendar.funnel.enabled', {
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1',
      path: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics'
    });
    expect(operations.auditOperatorConsoleSystemAction).toHaveBeenCalledWith('official.community-events.calendar.funnel.disabled', {
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1',
      path: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics'
    });
    expect(operations.rotateEventsCalendarSubscriptionToken).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(operations.publishEventsCalendar).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(operations.officialEventsProfileOptions).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      runtimeBindingId: 'runtime-1'
    });
    expect(operations.officialEventsAdoptionOptions).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      profileId: 'climbing',
      runtimeBindingId: 'runtime-1'
    });
  });

  it('serves official events calendar feeds without operator-console auth when tokenized', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const operations = {
      eventsCalendarSubscriptionDocument: vi.fn(async (_params: unknown, query: { disposition?: string | undefined }) => ({
        filename: 'scope-1-events.ics',
        mimeType: 'text/calendar; charset=utf-8',
        disposition: query.disposition === 'attachment' ? 'attachment' : 'inline',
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
      url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token'
    });
    const downloadResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token&disposition=attachment'
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe('inline; filename="scope-1-events.ics"');
    expect(response.headers['content-type']).toContain('text/calendar');
    expect(response.body).toContain('BEGIN:VCALENDAR');
    expect(downloadResponse.statusCode).toBe(200);
    expect(downloadResponse.headers['content-disposition']).toBe('attachment; filename="scope-1-events.ics"');
    expect(operations.eventsCalendarSubscriptionDocument).toHaveBeenCalledWith(
      { runtimeBindingId: 'runtime-1', scopeId: 'scope-1', calendarId: 'events' },
      { token: 'calendar-token' }
    );
    expect(operations.eventsCalendarSubscriptionDocument).toHaveBeenCalledWith(
      { runtimeBindingId: 'runtime-1', scopeId: 'scope-1', calendarId: 'events' },
      { token: 'calendar-token', disposition: 'attachment' }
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
      runtimeBindingId: 'docker-local',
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
      runtimeBindingId: 'docker-local',
      locale: 'pt-BR',
      outDir: '../outside',
      check: false,
      install: false
    })).rejects.toMatchObject({
      statusCode: 400
    });
  });

  it('wires manifest-driven navigation to page ids', () => {
    const app = operatorClientSource();

    expect(app).toContain('BrowserRouter');
    expect(app).toContain('routeForPage(page)');
    expect(app).toContain('pageIdForPath(location.pathname');
    expect(app).not.toContain('hashPageId()');
    expect(app).not.toContain('location.hash = id;');
    expect(app).not.toContain('currentHashPage()');
    expect(app).toContain('const PAGE_RENDERERS');
    expect(app).toContain('remoteAccess:');
    expect(app).toContain('language:');
    expect(app).toContain('renderOperatorConsolePage(routedProps)');
    expect(app).toContain('/api/v1/operator-console/private-manifest');
    expect(app).toContain('props.page.rendererOptions');
    expect(app).toContain('props.page.controlFilter');
    expect(app).not.toContain("page.id === 'platform-remote-access'");
    expect(app).not.toContain("page.id === 'platform-language'");
    expect(app).not.toContain("page.id === 'bot-profiles'");
    expect(app).not.toContain('CONTROL_PAGE_FILTERS');
  });

  it('routes Container Runtime to a dedicated lifecycle UI', () => {
    const app = operatorClientSource();

    expect(app).toContain('function ContainerRuntimePage');
    expect(app).toContain('containerRuntime:');
    expect(app).toContain('Platform Actions');
    expect(app).toContain('Persistent Volumes');
    expect(app).toContain('data.platformActions');
    expect(app).toContain('props.service.actions');
    expect(app).not.toContain('function actionIdsForService');
    expect(app).not.toContain('function platformActionIds');
    expect(app).not.toContain("'compose.bot.start'");
    expect(app).not.toContain("'compose.worker.start'");
    expect(app).not.toContain("'compose.operator-console.restart'");
    expect(app).toContain('runOperatorAction(props.action.id');
  });

  it('does not keep legacy browser-launch wrapper paths', () => {
    const packageJson = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));

    expect(packageJson.scripts).not.toHaveProperty('operator-console:open');
    expect(() => readFileSync(path.resolve('scripts/start-and-open-operator-console.mjs'), 'utf8')).toThrow();
    expect(() => readFileSync(path.resolve('scripts/open-operator-console.mjs'), 'utf8')).toThrow();
    expect(() => readFileSync(path.resolve('start-and-open-operator-console'), 'utf8')).toThrow();
  });

  it('splits plugin acquisition and installed-plugin management surfaces', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const eventsControls = readFileSync(path.resolve('src/plugins/official/community-events/controls.ts'), 'utf8');
    const assistantControls = readFileSync(path.resolve('src/plugins/official/nl-assistant/controls.ts'), 'utf8');
    const schemaForm = readFileSync(path.resolve('src/platform/operatorConsole/client/src/components/SchemaForm.tsx'), 'utf8');
    const guidedBuilder = readFileSync(path.resolve('src/platform/operatorConsole/client/src/components/GuidedBuilder.tsx'), 'utf8');
    const pluginsPage = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/plugins/PluginsPage.tsx'), 'utf8');
    const builderHost = readFileSync(path.resolve('src/platform/operatorConsole/client/src/builders/OperatorControlBuilderHost.tsx'), 'utf8');
    const builderRegistry = readFileSync(path.resolve('src/platform/operatorConsole/client/src/builders/operatorControlBuilderRegistry.tsx'), 'utf8');
    const operationsService = readFileSync(path.resolve('src/platform/operatorConsole/operationsService.ts'), 'utf8');
    const botRuntimeMain = readFileSync(path.resolve('src/runtime/botProfile/main.ts'), 'utf8');
    const agents = readFileSync(path.resolve('AGENTS.md'), 'utf8');
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('/api/v1/plugin-store');
    expect(app).toContain('function PluginsPage');
    expect(app).toContain("mode: 'catalog' | 'installed'");
    expect(app).toContain('Plugin Catalog');
    expect(app).toContain('Installed Plugins');
    expect(app).toContain('Registries');
    expect(app).toContain('Plugin Registries');
    expect(app).toContain('function RegistriesPanel');
    expect(app).toContain('/api/v1/plugin-store/registries');
    expect(app).toContain('Add registry');
    expect(app).toContain('function PluginSideloadPage');
    expect(app).toContain('/api/v1/plugins/sideload');
    expect(app).toContain('Install source');
    expect(modules).toContain("path: '/bot/plugins/wabs'");
    expect(app).not.toContain('Downloaded Plugins');
    expect(app).not.toContain('plugin-settings');
    expect(app).toContain('/api/v1/plugins/install');
    expect(app).toContain('/api/v1/plugins/remove');
    expect(app).not.toContain('function PluginScopeEnablement');
    expect(pluginsPage).not.toContain('function PluginScopeWorkspace');
    expect(pluginsPage).not.toContain('WorkbenchLayout');
    expect(pluginsPage).not.toContain('EntityWorkspace');
    expect(pluginsPage).not.toContain('Package & health');
    expect(pluginsPage).toContain("label: 'Package'");
    expect(pluginsPage).toContain("label: 'Safety & Health'");
    expect(pluginsPage).not.toContain("key: 'scopes'");
    expect(pluginsPage).not.toContain("label: 'Scopes & Config'");
    expect(app).not.toContain('/api/v1/plugins/scopes/enable');
    expect(app).not.toContain('/api/v1/plugins/scopes/disable');
    expect(app).toContain('function PluginConfigEditor');
    expect(app).toContain("withQueryParams('/api/v1/operator-console/controls'");
    expect(app).toContain('runtimeBindingId: props.runtimeBindingId');
    expect(app).toContain('SchemaForm');
    expect(app).toContain('inlineBuilderControlsFor');
    expect(app).toContain("stringValue(storage.path) !== 'enabled' || control.descriptor.ui.widget === 'builder'");
    expect(app).toContain('No UI controls are registered for this plugin scope.');
    expect(pluginsPage).not.toContain('OperatorControlBuilderHost');
    expect(pluginsPage).not.toContain('builderControlsFor');
    expect(pluginsPage).not.toContain('OPERATOR_CONTROL_BUILDERS');
    expect(pluginsPage).not.toContain('function EventsQuestionBuilder');
    expect(builderHost).not.toContain('OPERATOR_CONTROL_BUILDERS');
    expect(builderHost).toContain('registerOperatorControlBuilder');
    expect(builderHost).toContain('operatorControlBuilder(builderId)');
    expect(builderHost).toContain('function builderRendersInline');
    expect(builderRegistry).toContain('generic.endpoint-action-panel.v1');
    expect(builderRegistry).toContain('generic.endpoint-status-card.v1');
    expect(builderHost).toContain('function OperatorControlBuilderHost');
    expect(builderHost).toContain('BuilderTokenTemplateInput');
    expect(builderHost).toContain('GuidedBuilder');
    expect(builderHost).toContain('function EventsQuestionBuilder');
    expect(builderHost).toContain('function EventsTemplateBuilder');
    expect(builderHost).not.toContain('EVENTS_TEMPLATE_TOKEN_MIME');
    expect(builderHost).not.toContain('SEND_GROUP_HISTORY_TEMPLATE_TOKEN_MIME');
    expect(guidedBuilder).not.toContain('dangerouslySetInnerHTML');
    expect(guidedBuilder).not.toContain('draggable');
    expect(guidedBuilder).not.toContain('onDragStart');
    expect(guidedBuilder).not.toContain('contentEditable');
    expect(guidedBuilder).toContain('Input.TextArea');
    expect(guidedBuilder).toContain('HelpCircle');
    expect(guidedBuilder).toContain('description?: ReactNode');
    expect(guidedBuilder).toContain('section help');
    expect(guidedBuilder).toContain('onMouseDown={(event) => event.preventDefault()}');
    expect(guidedBuilder).toContain('rememberSelection');
    expect(guidedBuilder).toContain('clampSelectionOffset');
    expect(guidedBuilder).toContain('setSelectionRange');
    expect(builderHost).toContain('Response Classes');
    expect(builderHost).toContain('Poll Options');
    expect(builderHost).toContain('Poll Vote Counting');
    expect(builderHost).toContain('Counts as going');
    expect(builderHost).toContain('Counts as not going');
    expect(builderHost).toContain('eventPollOptionSelectOptions');
    expect(builderHost).toContain('Reusable meaning buckets for poll options');
    expect(builderHost).toContain('The exact WhatsApp poll choices');
    expect(builderHost).toContain('Shortcut for assigning the typed poll option IDs');
    expect(app).not.toContain("props.pluginId === 'official.community-events'");
    expect(app).not.toContain("props.pluginId === 'official.nl-assistant'");
    expect(eventsControls).toContain("builderId: 'official.community-events.event-profiles.v1'");
    expect(eventsControls).not.toContain("builderId: 'official.community-events.calendar-subscription.v1'");
    expect(eventsControls).toContain('Adopt an existing WhatsApp poll or event group');
    expect(eventsControls).not.toContain('poll/group pair');
    expect(eventsControls).toContain("options: '/api/v1/plugins/official.community-events/adoptions/:scopeId/options'");
    expect(eventsControls).toContain("options: '/api/v1/plugins/official.community-events/profiles/:scopeId/options'");
    expect(eventsControls).toContain("calendarState: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId'");
    expect(eventsControls).toContain("setFunnel: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/funnel'");
    expect(eventsControls).toContain("publish: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/publish'");
    expect(eventsControls).toContain("rotateToken: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/token'");
    expect(eventsControls).not.toContain("state: '/api/v1/plugins/official.community-events/calendar/:scopeId'");
    expect(assistantControls).toContain("builderId: 'official.nl-assistant.model-provider-test.v1'");
    expect(assistantControls).toContain("test: '/api/v1/plugins/official.nl-assistant/model-provider/test'");
    expect(builderHost).toContain('builderEndpoint(props.control');
    expect(builderHost).toContain("type EventAdoptionMode = 'poll' | 'group'");
    expect(builderHost).toContain('Allow current and future scope members');
    expect(builderHost).toContain('optionFilterProp="label"');
    expect(builderHost).toContain('Announcement group override');
    expect(builderHost).toContain('key={index}');
    expect(builderHost).not.toContain('key={`${index}-${choice.id}`}');
    expect(builderHost).toContain('Calendar export');
    expect(builderHost).toContain('Generate calendar');
    expect(builderHost).toContain('calendarId');
    expect(builderHost).toContain('Write a scoped .ics export for event subscribers.');
    expect(builderHost).toContain('Tailscale Funnel subscription');
    expect(builderHost).toContain('Enable public Funnel');
    expect(builderHost).toContain('Generated ICS');
    expect(builderHost).toContain('Events in feed');
    expect(builderHost).toContain('Local file updated');
    expect(builderHost).not.toContain('Funnel configured');
    expect(builderHost).toContain('Hosted ICS publication');
    expect(builderHost).toContain('Enable hosted ICS publication');
    expect(builderHost).toContain('Hosted ICS publication enabled.');
    expect(builderHost).toContain('Publication POST URL');
    expect(builderHost).toContain('Published feed ID');
    expect(builderHost).toContain('Shared secret');
    expect(builderHost).toContain('Publish now');
    expect(builderHost).toContain('Last successful push');
    expect(builderHost).toContain('Last push error time');
    expect(builderHost).toContain('saveCalendarResource');
    expect(builderHost).toContain('onBlur={(event) => void props.onCalendarSaved');
    expect(builderHost).toContain('adoptionSelectOptions');
    expect(builderHost).not.toContain('Poll message ID');
    expect(builderHost).not.toContain('Event group ID');
    expect(builderHost).not.toContain('Poll and group');
    expect(operationsService).toContain("mode: z.enum(['poll', 'group'])");
    expect(operationsService).toContain('officialEventsAdoptionOptions');
    expect(operationsService).toContain('officialEventsProfileOptions');
    expect(operationsService).toContain("messageType: 'poll_creation'");
    expect(operationsService).not.toContain("mode: z.enum(['poll', 'group', 'pair'])");
    expect(botRuntimeMain).toContain("mode: z.enum(['poll', 'group'])");
    expect(botRuntimeMain).not.toContain("mode: z.enum(['poll', 'group', 'pair'])");
    expect(builderHost).not.toContain('/api/v1/plugins/official.community-events/calendar/');
    expect(builderHost).not.toContain('/api/v1/plugins/official.nl-assistant/model-provider/test');
    expect(schemaForm).toContain("descriptor.ui.widget === 'builder'");
    expect(schemaForm).toContain('dedicated builder');
    expect(schemaForm).toContain('renderAfterControl');
    expect(agents).toContain('custom builder selection must be declared through backend/plugin/operator metadata');
    expect(agents).toContain('shared builder components');
    expect(app).not.toContain('questionsJson');
    expect(app).not.toContain('responseClassesJson');
    expect(app).not.toContain('optionsJson');
    expect(app).not.toContain('<DataTable rows={installations}');
    expect(app).not.toContain('function PluginManagementRowActions');
    expect(app).not.toContain('Raw Scope Config');
    expect(app).not.toContain('Save config');
    expect(app).not.toContain('Enabled Instances');
    expect(css).toContain('.operator-sider');
    expect(css).toContain('.guided-token-palette');
    expect(css).toContain('.events-row-grid');
  });

  it('renders normal operator arrays as responsive lists instead of tables', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('function ResourceList');
    expect(app).toContain('<ResourceList');
    expect(app).toContain('ResourceList rows={data.controls}');
    expect(app).toContain('Search by name, label, or ID');
    expect(app).not.toContain('function ResourceTable');
    expect(app).not.toContain('ResourceTable rows=');
    expect(modules).toContain("kind: 'list'");
    expect(modules).not.toContain("kind: 'table'");
    expect(app).toContain('data.metrics');
    expect(app).toContain('MetricCard title={stringValue(metric.label)}');
    expect(app).not.toContain('MetricCard title="Bots Running"');
    expect(app).not.toContain('WhatsApp sessions,');
    expect(app).not.toContain('MetricCard title="Profiles"');
    expect(app).not.toContain('bots running');
    expect(app).not.toContain('numberValue(profiles.running)');
    expect(css).toContain('@media (max-width: 767px)');
    expect(css).toContain('@media (min-width: 768px)');
    expect(css).toContain('.operator-content');
    expect(css).toContain('.schema-object-grid');
    expect(css).toContain('.schema-key-value-row');
    expect(css).toContain('.resource-list');
    expect(css).toContain('.resource-cell-code');
    expect(css).toContain('overflow-wrap: anywhere;');
    expect(css).toContain('.ant-drawer-content-wrapper');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(css).toContain('background: #000 !important;');
    expect(css).toContain('.ant-drawer-content');
    expect(css).toContain('.ant-menu-dark');
    expect(css).toContain('.resource-list-item');
    expect(css).toContain('.operator-sider .ant-layout-sider-children');
    expect(css).toContain('height: 100vh;');
    expect(css).toContain('.operator-workbench-rail');
    expect(css).toContain('max-height: calc(100vh - 104px);');
    expect(css).toContain('overscroll-behavior: contain;');
    expect(app).not.toContain('className="data-table"');
  });

  it('keeps plugin developer actions out of normal plugin management', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('Plugin Sideload');
    expect(modules).toContain("path: '/bot/plugins/sideload'");
    expect(app).toContain('Action Runner');
    expect(modules).toContain("path: '/bot/developer/actions'");
    expect(app).not.toContain("props.mode === 'pluginCatalog' ? <ActionRunner");
    expect(css).toContain('.login-card');
  });

  it('uses Runtime/WhatsApp/Bot navigation and omits page-title remote badges', () => {
    const layout = readFileSync(path.resolve('src/platform/operatorConsole/client/src/layout/OperatorLayout.tsx'), 'utf8');
    const topContextBar = readFileSync(path.resolve('src/platform/operatorConsole/client/src/layout/TopContextBar.tsx'), 'utf8');
    const paths = readFileSync(path.resolve('src/platform/operatorConsole/client/src/app/paths.ts'), 'utf8');
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(layout).toContain('navigationItems(props.pages)');
    expect(layout).toContain('navGroupKey(page.navGroup.id)');
    expect(layout).toContain('navSectionKey(page.navGroup.id, page.navSection.id)');
    expect(layout).not.toContain("pageItem('database')");
    expect(layout).not.toContain("label: 'Runtime'");
    expect(layout).toContain('operator-mobile-nav');
    expect(paths).not.toContain('EXPLICIT_PAGE_PATHS');
    expect(paths).toContain('page.path.startsWith');
    expect(modules).toContain("platformSettings: { id: 'platform-settings', label: 'Runtime'");
    expect(modules).toContain("path: '/whatsapp/sessions'");
    expect(modules).toContain("path: '/bot/profiles'");
    expect(modules).toContain("path: '/bot/plugins/sideload'");
    expect(topContextBar).not.toContain('<Tag');
    expect(topContextBar).not.toContain('props.manifest.remote.mode');
  });

  it('renders expanded scope dump data in the operator-console scopes page', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');
    const scopesPage = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/groups/ScopesPage.tsx'), 'utf8');

    expect(app).toContain('function GroupsPage');
    expect(app).toContain('function ScopesPage');
    expect(app).toContain('function GroupHierarchy');
    expect(app).toContain('function GroupDetailWorkspace');
    expect(app).not.toContain('function GroupDetailDrawer');
    expect(app).toContain("/api/v1/groups/tree");
    expect(app).toContain('function ManagementTab');
    expect(app).toContain('Remove from management');
    expect(app).toContain('Enroll in management');
    expect(app).toContain('/management-mode');
    expect(app).toContain('Inherit child modes');
    expect(app).toContain("api(`/api/v1/operator-console/actions/${actionId}`");
    expect(app).toContain("actionId: 'group.communityMap' | 'group.communityInherit'");
    expect(app).toContain('bulkMemberLiveDetails');
    expect(app).toContain('Loading member options...');
    expect(app).toContain('stringOptionsByPath={nativeControlStringOptions(descriptor, props.live, draft)}');
    expect(app).toContain('stringOptionsByPath={nativeControlStringOptions(selectedControl, bulkMemberLiveDetails, draft)}');
    expect(app).toContain('nativeControlStatesWithCatalogDescriptors(props.nativeControls?.controls ?? [], props.catalogControls)');
    expect(app).toContain('nativeCatalogControls={nativeCatalog.data?.controls}');
    expect(app).toContain('catalogControls={props.nativeCatalogControls}');
    expect(app).toContain('const draftResetKey = nativeControlDraftResetKey(props.control, props.defaultValue);');
    expect(app).toContain('}, [draftResetKey]);');
    expect(app).toContain('function widOptionsForNativeControl');
    expect(app).toContain('memberOptionPathsForNativeControl(control)');
    expect(app).toContain('optionsByPath[path] = options');
    expect(app).toContain('optionFilterProp="label"');
    expect(app).toContain('Live WhatsApp details are unavailable');
    expect(app).toContain('Attach scope');
    expect(modules).toContain('Groups & Communities');
    expect(modules).toContain('/api/v1/groups/:chatId/enrollment');
    expect(modules).toContain('/api/v1/groups/:chatId/scopes/:scopeId');
    expect(app).toContain("/api/v1/scopes");
    expect(app).toContain("/api/v1/scopes/tree");
    expect(app).toContain('function GroupsPage');
    expect(app).toContain('WorkbenchLayout');
    expect(app).toContain('EntityWorkspace');
    expect(app).toContain('function ScopeDetail');
    expect(app).toContain('Scope Tree');
    expect(app).toContain("preferredColumns={['id', 'kind', 'name'");
    expect(app).toContain('Scope Tree');
    expect(app).toContain('Community member archive access');
    expect(app).toContain('Command history fetch');
    expect(app).toContain('Global toggle enabled: chat archiving is on for all group scopes.');
    expect(app).toContain('Global toggle enabled: community member access is on for all managed community scopes.');
    expect(app).toContain('Global toggle enabled: /history fetch is on for all archived groups.');
    expect(app).toContain('Leave blank for indefinite message/search retention.');
    expect(scopesPage).toContain("stringValue(storage.path) !== 'enabled'");
    expect(scopesPage).toContain("confirmTitle: 'Enable plugin for scope'");
    expect(scopesPage).toContain('function PluginRelatedActions');
    expect(scopesPage).toContain('body: { scopeId: props.scopeId }');
    expect(scopesPage).toContain('function relatedControlActions');
    expect(app).not.toContain('<Drawer title={scopeLabel');
    expect(app).not.toContain('Require managed groups');
    expect(app).not.toContain('Require scoped groups');
    expect(app).not.toContain('data-policy-key="requireManagedGroup"');
    expect(app).not.toContain('data-policy-key="requireScope"');
    expect(app).not.toContain('<ActionRunner actions={props.actions}');
    expect(app).not.toContain("runAction({ actionId: 'group.attach'");
    expect(css).toContain('.page-stack');
    expect(css).toContain('grid-template-columns: minmax(0, 1fr);');
  });

  it('renders conversation chat archive backfill controls without legacy replay paths', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const actions = readFileSync(path.resolve('src/platform/operatorConsole/actionDefinitions.ts'), 'utf8');
    const controls = readFileSync(path.resolve('src/plugins/official/send-group-history/controls.ts'), 'utf8');
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain("withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true })");
    expect(app).toContain('function ArchiveHistoryBackfillCard');
    expect(app).toContain('function SendGroupHistoryPreparePanel');
    expect(app).toContain("official.send-group-history.prepare-history.v1");
    expect(app).toContain('Conversation History Backfill');
    expect(app).toContain('Prepare History');
    expect(app).toContain('Delivery Settings');
    expect(app).toContain('PDF caption');
    expect(app).toContain('Exempt groups');
    expect(app).toContain('History days');
    expect(app).toContain('Sendable');
    expect(app).toContain('function SendGroupHistoryGroupStatusList');
    expect(app).toContain('View group status');
    expect(app).toContain('Managed group status');
    expect(app).toContain('send-history-group-select');
    expect(app).toContain('SEND_GROUP_HISTORY_DISPLAY_TEMPLATE_VARIABLES');
    expect(app).toContain('maxTagCount="responsive"');
    expect(css).toContain('width: min(420px, calc(100vw - 64px));');
    expect(app).toContain('Ensure archive policy');
    expect(app).toContain('Fetch history');
    expect(app).toContain('Fetch all known');
    expect(app).toContain('onReplayAllKnown');
    expect(app).toContain('await runHistoryReplay(');
    expect(app).toContain('Scoped conversations');
    expect(app).toContain('Unscoped conversations');
    expect(app).toContain('function ArchiveChatCard');
    expect(app).toContain('Groups & Communities');
    expect(app).toContain('draftFilters');
    expect(app).toContain('appliedFilters');
    expect(app).toContain('sameArchiveFilters');
    expect(app).toContain("actionId: 'chatArchive.replayNow'");
    expect(app).toContain("mode: 'allKnownNonEmptyChats'");
    expect(app).toContain("builderEndpoint(props.control, 'replay')");
    expect(app).toContain('selectedHistoryChatIds');
    expect(app).toContain('archiveHistoryCandidates(archive.data?.historyCandidates');
    expect(app).toContain('archiveHistoryGroupOptions');
    expect(app).toContain('archive-history-backfill-select');
    expect(app).toContain('archive-history-candidate-section');
    expect(app).toContain('<StringListInput');
    expect(app).toContain('archiveChatSections(groupTree.data, chats, privateChatCandidates)');
    expect(app).toContain('archiveChatSelectOptions(sections)');
    expect(app).toContain('Retired Children Groups');
    expect(app).toContain('Retired Standalone Groups');
    expect(actions).toContain("id: 'official.send-group-history.ensureArchivePolicy'");
    expect(controls).toContain("builderId: 'official.send-group-history.prepare-history.v1'");
    expect(controls).toContain("control('exemptGroupChatIds'");
    expect(controls).toContain("control('historyDays'");
    expect(controls).toContain("control('introText'");
    expect(controls).toContain("control('ensureArchivePolicy'");
    expect(modules).toContain('/api/v1/plugins/official.send-group-history/:scopeId/preparation');
    expect(app).not.toContain('historyDisplayNameTemplate');
    expect(controls).not.toContain("control('historyDisplayNameTemplate'");
    expect(app).not.toContain('/api/v1/groups?filter=ENROLLED');
    expect(app).not.toContain('/api/v1/chat/archive-replay');
    expect(app).not.toContain('Community Grouping');
    expect(app).not.toContain('communityRows');
    expect(app).not.toContain('communityDisplayName ??');
    expect(app).not.toContain('communityName ??');
    expect(app).not.toContain('communityId');
    expect(app).not.toContain('Not in Groups & Communities');
    expect(app).not.toContain('function chatArchiveManagedGroupsBody');
    expect(app).not.toContain('data-chat-archive-managed-group');
    expect(app).not.toContain('data-chat-archive-select-all');
    expect(app).not.toContain('historyGroupSections');
    expect(css).toContain('.archive-history-backfill-select');
    expect(css).toContain('width: min(520px, calc(100vw - 64px));');
    expect(css).not.toContain('.archive-history-group-row');
    expect(css).toContain('.archive-chat-card');
    expect(css).toContain('.archive-replay-summary');
    expect(css).not.toContain('.archive-managed-group-row');
  });

  it('separates viewing and downloading chat archive exports in the operator-console UI', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();

    expect(app).toContain('/api/v1/chat/archive-export');
    expect(app).toContain("window.location.assign(exportUrl('pdf'))");
    expect(app).toContain("window.open(exportUrl('html', 'inline')");
    expect(app).toContain("params.set('disposition', disposition)");
    expect(app).toContain("window.location.assign(exportUrl('html'))");
    expect(app).toContain("window.location.assign(exportUrl('txt'))");
    expect(app).toContain('function ArchivePolicy');
    expect(app).toContain("api('/api/v1/chat/archive-policy'");
    expect(app).toContain('Turn on chat archiving for all group scopes');
    expect(app).toContain('Turn on community member access for all managed community scopes');
    expect(app).toContain('scopePolicies: asRecord(record.scopePolicies)');
    expect(app).toContain('Leave blank for indefinite message/search retention.');
    expect(app).toContain('Manual scope IDs');
    expect(app).not.toContain('data-chat-archive-download-open');
    expect(app).not.toContain('downloadAndOpenChatArchive');
    expect(css).toContain('.log-block');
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
    const app = operatorClientSource();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('function ActionRunner');
    expect(app).toContain('function QuickActions');
    expect(app).toContain('function WorkbenchPage');
    expect(modules).toContain("renderer: 'workbench'");
    expect(modules).toContain("title: 'Command Parity'");
    expect(modules).toContain("valuePath: 'controls'");
    expect(modules).toContain("path: '/runtime/policy'");
    expect(app).toContain('auditOps:');
    expect(app).not.toContain('audit:');
    expect(app).not.toContain('outbox:');
    expect(app).toContain('function ObservabilityPage');
    expect(app).toContain("runOperatorAction('outbox.show'");
    expect(app).toContain("runOperatorAction('outbox.retry'");
    expect(app).toContain('/api/v1/operator-console/actions/');
    expect(app).toContain('Action Runner');
    expect(app).toContain('SchemaValueInput');
    expect(app).not.toContain('Raw Action Runner');
    expect(app).not.toContain('JSON body');
    expect(modules).toContain('operator-console-settings');
    expect(modules).toContain('platform-language');
    expect(modules).toContain('platform-remote-access');
    expect(modules).toContain('secret-resolution');
    expect(modules).toContain('app-bootstrap');
    expect(modules).toContain('database-settings');
    expect(app).not.toContain("page === 'platform-settings'");
    expect(app).not.toContain("page === 'language'");
    expect(app).toContain('DeveloperToolsPage');
    expect(app).toContain('ResourceList rows={data.controls}');
    expect(app).not.toContain('refreshContactsButton');
    expect(app).not.toContain('account.refreshContacts');
  });

  it('auto-saves ordinary catalog controls without reloading the page', () => {
    const app = operatorClientSource();

    expect(app).toContain('function ControlField');
    expect(app).toContain('onCommit={(value) => void input.save(value)}');
    expect(app).toContain('props.onCommit(checked)');
    expect(app).toContain('function SchemaValueInput');
    expect(app).toContain("supportedValuesOf('timeZone')");
    expect(app).toContain("schema.format !== 'timezone'");
    expect(app).toContain('showSearch={options.length > 8}');
    expect(app).toContain('window.confirm');
    expect(app).toContain('descriptor.dangerous');
    expect(app).not.toContain('window.location.reload');
  });

  it('uses the React login route for entry auth without legacy login assets', () => {
    const app = operatorClientSource();

    expect(app).toContain('function LoginPage');
    expect(app).toContain("/api/v1/auth/session");
    expect(app).toContain('history.replaceState');
    expect(app).toContain('BrowserRouter');
    expect(app).not.toContain('/login.html');
    expect(app).not.toContain('/login.js');
    expect(() => readFileSync(path.resolve('public/operator-console/login.js'), 'utf8')).toThrow();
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

  it('routes group management controls through dedicated domain endpoints', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      updateGroupEnrollment: vi.fn(async (body: unknown) => ({ ok: true, body })),
      updateGroupManagementMode: vi.fn(async (body: unknown) => ({ ok: true, body })),
      attachGroupScope: vi.fn(async (body: unknown) => ({ ok: true, body })),
      detachGroupScope: vi.fn(async (body: unknown) => ({ ok: true, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: operations as never
    });
    const headers = await authenticatedHeaders(server);

    await server.inject({
      method: 'PATCH',
      url: '/api/v1/groups/123%40g.us/enrollment',
      headers,
      payload: { action: 'enroll', runtimeBindingId: 'binding-1' }
    });
    await server.inject({
      method: 'PATCH',
      url: '/api/v1/groups/123%40g.us/management-mode',
      headers,
      payload: { mode: 'MANAGE', runtimeBindingId: 'binding-1' }
    });
    await server.inject({
      method: 'POST',
      url: '/api/v1/groups/123%40g.us/scopes/scope-1',
      headers,
      payload: { runtimeBindingId: 'binding-1' }
    });
    await server.inject({
      method: 'DELETE',
      url: '/api/v1/groups/123%40g.us/scopes/scope-1?runtimeBindingId=binding-1',
      headers
    });
    await server.close();

    expect(operations.updateGroupEnrollment).toHaveBeenCalledWith({
      chatId: '123@g.us',
      action: 'enroll',
      runtimeBindingId: 'binding-1'
    });
    expect(operations.updateGroupManagementMode).toHaveBeenCalledWith({
      chatId: '123@g.us',
      mode: 'MANAGE',
      runtimeBindingId: 'binding-1'
    });
    expect(operations.attachGroupScope).toHaveBeenCalledWith({
      chatId: '123@g.us',
      scopeId: 'scope-1',
      runtimeBindingId: 'binding-1'
    });
    expect(operations.detachGroupScope).toHaveBeenCalledWith({
      chatId: '123@g.us',
      scopeId: 'scope-1',
      runtimeBindingId: 'binding-1'
    });
  });

  it('routes reusable profile template creation through the profile service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const profiles = {
      createProfileTemplate: vi.fn(async () => undefined),
      launcherState: vi.fn(async () => ({
        selectedEnvFile: '.env',
        profiles: [],
        sessions: [],
        profileTemplates: [{ botProfileId: 'support', botProfileDisplayName: 'Support', bindingCount: 0 }],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: true,
          requireAuth: true,
          logs: ''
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

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/profiles/templates',
      headers: await authenticatedHeaders(server),
      payload: { botProfileId: 'support', botProfileDisplayName: 'Support' }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(profiles.createProfileTemplate).toHaveBeenCalledWith({
      botProfileId: 'support',
      botProfileDisplayName: 'Support'
    });
    expect(response.json().profileTemplates).toEqual([
      { botProfileId: 'support', botProfileDisplayName: 'Support', bindingCount: 0 }
    ]);
  });

  it('routes reusable profile detail and config editing through the profile service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const detail = {
      profile: { botProfileId: 'support', botProfileDisplayName: 'Support', bindingCount: 1 },
      config: {
        botProfileDisplayName: 'Support',
        settings: {
          enableWhatsappRuntime: true,
          startOnOperatorConsoleBoot: false,
          waLinkMethod: 'qr',
          waPairingPhoneNumber: '',
          waPairingCodeShowNotification: true,
          waPairingCodeIntervalMs: 180000
        }
      },
      attachedProfiles: [],
      availableSessions: []
    };
    const profiles = {
      profileTemplateDetail: vi.fn(async () => detail),
      saveProfileTemplateConfig: vi.fn(async () => ({ ...detail, config: { ...detail.config, botProfileDisplayName: 'Support Ops' } })),
      launcherState: vi.fn(async () => ({
        selectedEnvFile: '.env',
        profiles: [],
        sessions: [],
        profileTemplates: [detail.profile],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: true,
          requireAuth: true,
          logs: ''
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
    const [getResponse, patchResponse] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/profiles/templates/support', headers }),
      server.inject({
        method: 'PATCH',
        url: '/api/v1/profiles/templates/support/config',
        headers,
        payload: {
          botProfileDisplayName: 'Support Ops',
          settings: { enableWhatsappRuntime: true, startOnOperatorConsoleBoot: true }
        }
      })
    ]);
    await server.close();

    expect(getResponse.statusCode).toBe(200);
    expect(patchResponse.statusCode).toBe(200);
    expect(profiles.profileTemplateDetail).toHaveBeenCalledWith('support');
    expect(profiles.saveProfileTemplateConfig).toHaveBeenCalledWith('support', {
      botProfileDisplayName: 'Support Ops',
      settings: { enableWhatsappRuntime: true, startOnOperatorConsoleBoot: true }
    });
    expect(patchResponse.json().config.botProfileDisplayName).toBe('Support Ops');
  });

  it('routes reusable profile template unbind and deletion through the profile service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const profiles = {
      deleteProfileTemplate: vi.fn(async () => ({ botProfileId: 'support', deletedBindings: 2, deleted: true })),
      launcherState: vi.fn(async () => ({
        selectedEnvFile: '.env',
        profiles: [],
        sessions: [],
        profileTemplates: [],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: true,
          requireAuth: true,
          logs: ''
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

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/profiles/templates/support',
      headers: await authenticatedHeaders(server)
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(profiles.deleteProfileTemplate).toHaveBeenCalledWith('support');
    expect(response.json().profileTemplates).toEqual([]);
  });

  it('routes session-owned WhatsApp linking operations through the link service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const whatsappLinks = {
      linkNewSession: vi.fn(async (body: unknown) => ({ ok: true, body })),
      startSessionLink: vi.fn(async (accountId: string, body: unknown) => ({ accountId, body, started: true })),
      sessionState: vi.fn(async (accountId: string) => ({ accountId, session: null })),
      requestPairingCode: vi.fn(async (accountId: string, body: unknown) => ({ accountId, body })),
      stopLinkSession: vi.fn(async (accountId: string) => ({ accountId, stopped: true })),
      forgetSession: vi.fn(async (accountId: string, body: unknown) => ({ accountId, body, deleted: true })),
      isSessionLinking: vi.fn(() => false)
    };
    const server = createOperatorConsoleServer({
      config,
      auth: new OperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      profiles: { launcherState: vi.fn() } as never,
      operations: {} as never,
      whatsappLinks: whatsappLinks as never
    });
    const headers = await authenticatedHeaders(server);

    const [create, state, start, pairing, stop, forget] = await Promise.all([
      server.inject({ method: 'POST', url: '/api/v1/whatsapp-sessions/link', headers, payload: { displayName: 'Support WA' } }),
      server.inject({ method: 'GET', url: '/api/v1/whatsapp-sessions/account-a/link', headers }),
      server.inject({ method: 'POST', url: '/api/v1/whatsapp-sessions/account-a/link', headers, payload: { stopRunningRuntime: true } }),
      server.inject({
        method: 'POST',
        url: '/api/v1/whatsapp-sessions/account-a/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 111' }
      }),
      server.inject({ method: 'DELETE', url: '/api/v1/whatsapp-sessions/account-a/link', headers }),
      server.inject({ method: 'DELETE', url: '/api/v1/whatsapp-sessions/account-a', headers, payload: { confirm: true } })
    ]);
    await server.close();

    expect(create.statusCode).toBe(200);
    expect(state.statusCode).toBe(200);
    expect(start.statusCode).toBe(200);
    expect(pairing.statusCode).toBe(200);
    expect(stop.statusCode).toBe(200);
    expect(forget.statusCode).toBe(200);
    expect(whatsappLinks.linkNewSession).toHaveBeenCalledWith({ displayName: 'Support WA' });
    expect(whatsappLinks.sessionState).toHaveBeenCalledWith('account-a');
    expect(whatsappLinks.startSessionLink).toHaveBeenCalledWith('account-a', { stopRunningRuntime: true });
    expect(whatsappLinks.requestPairingCode).toHaveBeenCalledWith('account-a', { phoneNumber: '+351 999 000 111' });
    expect(whatsappLinks.stopLinkSession).toHaveBeenCalledWith('account-a');
    expect(whatsappLinks.forgetSession).toHaveBeenCalledWith('account-a', { confirm: true });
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
      headers: await authenticatedHeaders(server),
      payload: { stopRunningRuntime: true }
    });
    const assignResponse = await server.inject({
      method: 'PATCH',
      url: '/api/v1/profiles/.env.bot-a/account',
      headers: await authenticatedHeaders(server),
      payload: { whatsAppSessionId: 'account-b', whatsAppSessionDisplayName: 'Support WA' }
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
    expect(profiles.deleteProfile).toHaveBeenCalledWith('.env.bot-a', { stopRunningRuntime: true });
    expect(assignResponse.statusCode).toBe(404);
    expect(operations.executeOperatorConsoleAction).not.toHaveBeenCalled();
  });

  it('reports command-to-console parity status', async () => {
    const db = runtimeBindingDb();
    const inventory = await new OperatorConsoleOperationsService(db as never, appConfig({ BOT_PROFILE_ID: 'docker-local' }) as never).commandInventory({
      runtimeBindingId: 'docker-local'
    });
    const byCommand = new Map(inventory.map((command) => [command.command, command]));

    expect(byCommand.get('/gm restore')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['group.restore']
    });
    expect(byCommand.get('/whoami')).toMatchObject({
      invocation: 'either',
      conversation: 'same_chat',
      requiredBotCapabilities: [],
      newcomerGuideEligible: true
    });
    expect(byCommand.get('/om accept')).toMatchObject({
      invocation: 'private_only',
      newcomerGuideEligible: false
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
        ? { ok: true, whatsAppSessionId: 'docker-local', runtimeBindingId: 'docker-local', botProfileId: 'docker-local' }
        : urlText.includes('/internal/admin/actions/group.attach')
          ? {
              ok: true,
              actionId: 'group.attach',
              result: { scopeId: 'scope-1', chatId: '120363427548927966@g.us', attached: true, participantCount: 2 }
            }
          : urlText.includes('/internal/admin/actions/chatArchive.replayNow')
            ? {
                ok: true,
                actionId: 'chatArchive.replayNow',
                result: {
                  chatCount: 1,
                  results: [{ chatId: '120363427548927966@g.us', fetched: 5, considered: 5, archived: 4, skipped: 1 }],
                  totals: { fetched: 5, considered: 5, archived: 4, skipped: 1, skippedReasons: {} }
                }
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
      ...runtimeBindingDb({ envFile: '.env.docker-local' }),
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const runtimeOperations = new OperatorConsoleOperationsService(db as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' })).resolves.toMatchObject({
      ok: true,
      result: [{ chatId: '123@g.us' }]
    });
    await expect(runtimeOperations.executeOperatorConsoleAction('group.attach', {
      scopeId: 'scope-1',
      chatId: '120363427548927966@g.us',
      runtimeBindingId: 'docker-local',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { attached: true, participantCount: 2 }
    });
    await expect(runtimeOperations.executeOperatorConsoleAction('chatArchive.replayNow', {
      chatIds: ['120363427548927966@g.us', 'alice@c.us'],
      mode: 'allKnownNonEmptyChats',
      limit: 500,
      runtimeBindingId: 'docker-local',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { chatCount: 1 }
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
        runtimeBindingId: 'docker-local',
        confirm: true
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(6, new URL('http://localhost:3000/internal/admin/actions/chatArchive.replayNow'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatIds: ['120363427548927966@g.us', 'alice@c.us'],
        mode: 'allKnownNonEmptyChats',
        limit: 500
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
  });

  it('returns live group detail warning payloads when both runtime and cached status fail', async () => {
    const operations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env' }) as never, appConfig({ BOT_PROFILE_ID: 'docker-local' }));
    const operationHooks = operations as unknown as {
      executeRuntimeBridgeAction: ReturnType<typeof vi.fn>;
      resolveGroupBinding: ReturnType<typeof vi.fn>;
      groupManagerForBinding: ReturnType<typeof vi.fn>;
    };
    operationHooks.executeRuntimeBridgeAction = vi.fn(async () => {
      throw new Error('bridge offline');
    });
    operationHooks.resolveGroupBinding = vi.fn(async () => ({
      runtimeBindingId: 'docker-local',
      whatsAppSessionId: 'docker-local',
      botProfileId: 'docker-local',
      envFile: '.env',
      label: 'docker-local'
    }));
    operationHooks.groupManagerForBinding = vi.fn(() => ({
      getGroupStatus: vi.fn(async () => {
        throw new Error('cached group missing');
      })
    }));

    await expect(operations.groupLiveDetail({ chatId: '120363427548927966@g.us', runtimeBindingId: 'docker-local' })).resolves.toMatchObject({
      status: null,
      participants: [],
      contacts: [],
      liveError: 'bridge offline Cached group status is also unavailable: cached group missing'
    });
  });

  it('passes the inactive group tree query flag to the selected binding manager', async () => {
    const operations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env' }) as never, appConfig({ BOT_PROFILE_ID: 'docker-local' }));
    const communityTree = vi.fn(async () => ({
      ok: true,
      groups: [],
      communities: [],
      standaloneGroups: [],
      orphanChildGroups: []
    }));
    const operationHooks = operations as unknown as {
      databaseStatus: ReturnType<typeof vi.fn>;
      groupBindingOptions: ReturnType<typeof vi.fn>;
      groupManagerForBinding: ReturnType<typeof vi.fn>;
    };
    operationHooks.databaseStatus = vi.fn(async () => ({ ok: true }));
    operationHooks.groupBindingOptions = vi.fn(async () => [{
      runtimeBindingId: 'docker-local',
      whatsAppSessionId: 'docker-local',
      botProfileId: 'docker-local',
      envFile: '.env',
      label: 'docker-local'
    }]);
    operationHooks.groupManagerForBinding = vi.fn(() => ({ communityTree }));

    await operations.groupCommunityTree({ runtimeBindingId: 'docker-local', includeInactive: 'true' });
    expect(communityTree).toHaveBeenLastCalledWith(undefined, { includeInactive: true });

    await operations.groupCommunityTree({ runtimeBindingId: 'docker-local', includeInactive: 'false' });
    expect(communityTree).toHaveBeenLastCalledWith(undefined, { includeInactive: false });
  });

  it('builds archive history candidates for scoped, unscoped, unmanaged, and private chats', async () => {
    const db = {
      waMessage: {
        groupBy: vi.fn(async () => [
          {
            chatId: 'scoped@g.us',
            _count: { _all: 10 },
            _min: { timestamp: new Date('2026-06-01T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-02T09:00:00.000Z') }
          },
          {
            chatId: 'unscoped@g.us',
            _count: { _all: 5 },
            _min: { timestamp: new Date('2026-06-03T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-04T09:00:00.000Z') }
          },
          {
            chatId: 'unmanaged@g.us',
            _count: { _all: 2 },
            _min: { timestamp: new Date('2026-06-05T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-06T09:00:00.000Z') }
          },
          {
            chatId: 'alice@c.us',
            _count: { _all: 1 },
            _min: { timestamp: new Date('2026-06-07T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-08T09:00:00.000Z') }
          }
        ])
      },
      waMessageSearchDocument: {
        groupBy: vi.fn(async () => [
          {
            chatId: 'archived-only@g.us',
            _count: { _all: 3 },
            _min: { timestamp: new Date('2026-06-09T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-10T09:00:00.000Z') }
          }
        ])
      },
      waChat: {
        findMany: vi.fn(async () => [
          { chatId: 'alice@c.us', context: 'PRIVATE', displayName: null, lastMessageAt: null, groupId: null },
          { chatId: 'archived-only@g.us', context: 'GROUP', displayName: 'Archived Only', lastMessageAt: null, groupId: null }
        ])
      },
      groupRegistry: {
        findMany: vi.fn(async () => [
          {
            id: 'group-scoped',
            chatId: 'scoped@g.us',
            displayName: 'Scoped Group',
            enrollmentStatus: 'ENROLLED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            scopes: [{ scope: { id: 'scope-1', name: 'Scope One', kind: 'TEAM' } }]
          },
          {
            id: 'group-unscoped',
            chatId: 'unscoped@g.us',
            displayName: 'Unscoped Group',
            enrollmentStatus: 'ENROLLED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            scopes: []
          },
          {
            id: 'group-discovered',
            chatId: 'discovered@g.us',
            displayName: 'Discovered Group',
            enrollmentStatus: 'DISCOVERED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            scopes: []
          }
        ])
      },
      waContactSnapshot: {
        findMany: vi.fn(async () => [{ wid: 'alice@c.us', displayName: 'Alice Example' }])
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, {} as never) as unknown as {
      archiveHistoryCandidatesForRuntime(context: { runtimeBindingId: string }): Promise<Array<Record<string, unknown>>>;
    };

    await expect(operations.archiveHistoryCandidatesForRuntime({ runtimeBindingId: 'docker-local' })).resolves.toMatchObject([
      { chatId: 'scoped@g.us', category: 'scoped', scoped: true, chatDisplayName: 'Scoped Group', ledgerMessageCount: 10 },
      { chatId: 'discovered@g.us', category: 'unscoped-managed', scoped: false, chatDisplayName: 'Discovered Group', ledgerMessageCount: 0 },
      { chatId: 'unscoped@g.us', category: 'unscoped-managed', scoped: false, chatDisplayName: 'Unscoped Group', ledgerMessageCount: 5 },
      { chatId: 'archived-only@g.us', category: 'unmanaged-group', scoped: false, chatDisplayName: 'Archived Only', archivedMessageCount: 3 },
      { chatId: 'unmanaged@g.us', category: 'unmanaged-group', scoped: false, chatDisplayName: 'unmanaged@g.us', ledgerMessageCount: 2 },
      { chatId: 'alice@c.us', category: 'private', scoped: false, chatDisplayName: 'Alice Example', ledgerMessageCount: 1 }
    ]);
  });

  it('routes runtime actions to the selected bot profile bridge', async () => {
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? { ok: true, whatsAppSessionId: 'account-a', runtimeBindingId: 'binding-a', botProfileId: 'bot-a' }
        : { ok: true, actionId: 'group.discover', result: [{ chatId: '123@g.us', displayName: 'Group' }] }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      ...runtimeBindingDb({
        runtimeBindingId: 'binding-a',
        whatsAppSessionId: 'account-a',
        botProfileId: 'bot-a',
        envFile: '.env.bot-a'
      }),
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const runtimeOperations = new OperatorConsoleOperationsService(db as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        botProfileId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'binding-a' }))
      .resolves.toMatchObject({
        ok: true,
        result: [{ chatId: '123@g.us' }]
      });

    expect(fetchMock).toHaveBeenNthCalledWith(1, new URL('http://host.docker.internal:3210/internal/runtime/status'), expect.objectContaining({
      headers: expect.objectContaining({ 'x-wa-bot-admin-token': 'bot-a-token' })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL('http://host.docker.internal:3210/internal/admin/actions/group.discover'), expect.objectContaining({
      body: JSON.stringify({ runtimeBindingId: 'binding-a' })
    }));
  });

  it('rejects retired runtime WhatsApp linking actions from the operator-console action surface', async () => {
    const runtimeOperations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env.docker-local' }) as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.pairing.request', {}))
      .rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringContaining('Unknown operator-console action')
      });
    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.session.unpair', { confirm: true }))
      .rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringContaining('Unknown operator-console action')
      });
  });

  it('reports actionable runtime bridge fetch failures', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    const runtimeOperations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env.docker-local' }) as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      BOT_PROFILE_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' }))
      .rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('Start or restart the selected bot profile')
      });
    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' }))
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

function controlCatalogDb(input: { installedPluginIds?: string[] | undefined } = {}) {
  return {
    pluginInstallation: {
      findMany: vi.fn(async () => (input.installedPluginIds ?? []).map((pluginId, index) => ({
        pluginId,
        status: 'INSTALLED',
        installedAt: new Date(Date.UTC(2026, 0, index + 1))
      })))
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

function operatorClientSource(): string {
  return readClientFiles(path.resolve('src/platform/operatorConsole/client/src'))
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

function operatorClientStyles(): string {
  return readFileSync(path.resolve('src/platform/operatorConsole/client/src/styles.css'), 'utf8');
}

function readClientFiles(directory: string): string[] {
  return readdirSync(directory)
    .flatMap((entry) => {
      const file = path.join(directory, entry);
      return statSync(file).isDirectory() ? readClientFiles(file) : [file];
    })
    .sort();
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
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        whatsAppSessionId: where.id,
        botProfileId: where.id,
        envFile: `.env.${where.id}`
      }))
    },
    languagePackInstallation: {
      findMany: vi.fn(async () => input.installedPacks ?? [])
    },
    localePreference: {
      findMany: vi.fn(async () => input.preferences ?? [])
    }
  };
}

function runtimeBindingDb(input: {
  runtimeBindingId?: string | undefined;
  whatsAppSessionId?: string | undefined;
  botProfileId?: string | undefined;
  envFile?: string | null | undefined;
} = {}) {
  const runtimeBindingId = input.runtimeBindingId ?? 'docker-local';
  return {
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === runtimeBindingId
        ? {
            id: runtimeBindingId,
            whatsAppSessionId: input.whatsAppSessionId ?? runtimeBindingId,
            botProfileId: input.botProfileId ?? runtimeBindingId,
            envFile: input.envFile === undefined ? `.env.${runtimeBindingId}` : input.envFile
          }
        : null)
    }
  };
}

function hybridFeatureTransportStatus() {
  return {
    mode: 'hybrid' as const,
    activeProviderId: 'whatsmeow' as const,
    fallbackActive: false,
    components: [
      {
        providerId: 'whatsmeow' as const,
        role: 'primary' as const,
        ready: true,
        connected: true,
        state: 'ready' as const,
        userWid: '351920121402@c.us'
      },
      {
        providerId: 'web' as const,
        role: 'feature' as const,
        ready: false,
        connected: false,
        state: 'idle' as const,
        message: 'web feature provider is idle and starts on demand.'
      },
      {
        providerId: 'whatsapp-rust' as const,
        role: 'feature' as const,
        ready: false,
        connected: false,
        state: 'idle' as const,
        message: 'whatsapp-rust feature provider is idle and starts on demand.'
      }
    ]
  };
}

function appConfig(input: {
  BOT_PROFILE_ID: string;
  PLUGIN_DATABASE_DIR?: string | undefined;
  PIWIGO_GALLERY_DEFAULT_BASE_URL?: string | undefined;
  PIWIGO_GALLERY_DEFAULT_BOT_SECRET?: string | undefined;
  PIWIGO_GALLERY_ACCOUNT_PROFILE_URL?: string | undefined;
}) {
  return {
    WHATSAPP_SESSION_ID: input.BOT_PROFILE_ID,
    RUNTIME_BINDING_ID: input.BOT_PROFILE_ID,
    BOT_PROFILE_ID: input.BOT_PROFILE_ID,
    PLUGIN_DATABASE_DIR: input.PLUGIN_DATABASE_DIR ?? makeTempDir(),
    PIWIGO_GALLERY_DEFAULT_BASE_URL: input.PIWIGO_GALLERY_DEFAULT_BASE_URL ?? '',
    PIWIGO_GALLERY_DEFAULT_BOT_SECRET: input.PIWIGO_GALLERY_DEFAULT_BOT_SECRET ?? '',
    PIWIGO_GALLERY_ACCOUNT_PROFILE_URL: input.PIWIGO_GALLERY_ACCOUNT_PROFILE_URL ?? '',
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
