import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BotProfileKind } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { officialPluginInstallation } from './officialPluginInstallationsFixture';
import { resolveLocalizedTextTree } from '../packages/plugin-sdk/src/configuration';
import {
  assertAllowedBind,
  loadOperatorConsoleConfig,
  OPERATOR_CONSOLE_SESSION_URL
} from '../src/platform/operatorConsole/config';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import {
  OperatorConsoleOperationsService,
  PLUGIN_CONSOLE_ACTION_STILL_RUNNING,
  PLUGIN_CONSOLE_ACTION_WAIT_MS,
  durableDismantleResultComplete
} from '../src/platform/operatorConsole/operationsService';
import { runtimeBridgeErrorMessage } from '../src/platform/operatorConsole/runtimeBridgeClient';
import { publishEventCalendarFromOperator } from '../.cache/official-plugin-tests/community-events/src/eventCalendarPublication';
import { OPERATOR_CONSOLE_ACTIONS } from '../src/platform/operatorConsole/actionDefinitions';
import { OperatorConsoleAccountRuntimeService } from '../src/platform/operatorConsole/accountRuntimeService';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import { buildOperatorConsoleOverview } from '../src/platform/operatorConsole/overviewService';
import {
  loadAccountRuntimeSettings,
  loadOperatorConsoleSelectedEnv,
  normalizeCreateAccountRuntimeInput,
  TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS,
  whatsappSessionLocalAuthPath
} from '../src/platform/operatorConsole/envFile';
import { AccountManager } from '../src/platform/governance/accounts/accountManager';
import { loadRuntimeEnv } from '../src/platform/config/env';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import { OwnerManager } from '../src/platform/governance/owners/ownerManager';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';
import { ScopeDuplicationService } from '../src/platform/governance/scopes/scopeDuplicationService';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { ChatArchivePolicy } from '../src/platform/chatArchive/chatArchiveService';
import { ChatArchiveExportService } from '../src/platform/chatArchive/chatArchiveExportService';
import { CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH } from '../src/platform/chatArchive/chatArchiveHtmlEnhancement';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../src/platform/transport/transportFileLoader';
import {
  DEFAULT_EVENT_CALENDAR_HINT_TEMPLATE,
  DEFAULT_EVENT_EDIT_ANNOUNCEMENT_TEMPLATE,
  DEFAULT_EVENT_WEATHER_TEMPLATE,
  parseEventsConfig
} from '../.cache/official-plugin-tests/community-events/src/config';
import {
  eventAttendanceLifecycleRequest,
  eventAttendanceSnapshotSha256
} from '../.cache/official-plugin-tests/community-events/src/attendanceLifecycle';
import { EVENTS_PLUGIN_ID, eventsDatabases } from '../.cache/official-plugin-tests/community-events/src/manifest';
import type { PollAssistantLifecycleSnapshot } from '../.cache/official-plugin-tests/poll-assistant/src/lifecycleServiceApi';
import {
  eventsDatabase,
  getEvent,
  insertEvent,
  recordCalendarPublicationStatus,
  type NewStoredEventRecord,
  type StoredEventRecord
} from '../.cache/official-plugin-tests/community-events/src/store';
import { EventsConsoleOperations } from '../.cache/official-plugin-tests/community-events/src/consoleOperations';
import { sendGroupHistoryPlugin } from '../.cache/official-plugin-tests/send-group-history/src';
import { parseSendGroupHistoryConfig } from '../.cache/official-plugin-tests/send-group-history/src/config';
import { installEventsConsoleFixture } from './eventsConsoleFixture';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

/** The shared plugin operation route's service call, as the removed per-plugin service methods made it. */
function pluginCall(service: { pluginOperation(input: { pluginId: string; operation: string; payload: unknown }, runtime: { runtimeBindingId: string }): Promise<unknown> },
  pluginId: string, operation: string, payload: Record<string, unknown>) {
  return service.pluginOperation({ pluginId, operation, payload }, { runtimeBindingId: payload.runtimeBindingId as string });
}


const tempDirs: string[] = [];
const TEST_CONSOLE_OWNER_USER_ID = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const TEST_CONSOLE_CANONICAL_ORIGIN = 'https://wabp.topomare.de';
const TEST_CONSOLE_TAILSCALE_ORIGIN = 'https://wa-bot-operator-console.example.ts.net';
const TEST_TOPOMARE_SESSION = 's'.repeat(43);
const TEST_TOPOMARE_CSRF = 'c'.repeat(43);

function operatorConsoleIdentityAddresses(): IdentityAddressTestDouble {
  return new IdentityAddressTestDouble([{
    wid: `topomare-${TEST_CONSOLE_OWNER_USER_ID}@system`,
    identityId: 'operator-console-actor'
  }]);
}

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

  it('loads a selected runtime descriptor without inheriting receiver-only MFA configuration', () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env.bot-a'), [
      'DATABASE_URL=postgresql://user:pass@postgres:5432/wa_bot',
      'TOPOMARE_MFA_WHATSAPP_CONFIG_GID=1002',
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE=/host/mfa/bearer-token',
      'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE=/host/mfa/fingerprint-key',
      'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE=/host/mfa/runtime-receipt.json',
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE=/run/wabp-topomare-mfa/bearer-token',
      'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE=/run/wabp-topomare-mfa/fingerprint-key',
      'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=/run/wabp-topomare-mfa/runtime-receipt.json',
      'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT=7',
      'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT=70',
      'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS=700',
      'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS=2700'
    ].join('\n'));
    const env: NodeJS.ProcessEnv = {
      BOT_ENV_FILE: '.env.bot-a',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/inherited/receiver-secret'
    };

    loadOperatorConsoleSelectedEnv(repoRoot, env);
    const reloadedEnv = loadRuntimeEnv(env, repoRoot).env;

    expect(env.DATABASE_URL).toBe('postgresql://user:pass@postgres:5432/wa_bot');
    for (const key of TOPOMARE_MFA_RUNTIME_DEPLOYMENT_KEYS) {
      expect(reloadedEnv[key]).not.toContain('/host/mfa/');
      expect(reloadedEnv[key]).not.toContain('/run/wabp-topomare-mfa/');
      expect(reloadedEnv[key]).not.toBe('1002');
    }
    expect(reloadedEnv.TOPOMARE_MFA_WHATSAPP_CONFIG_GID).toBe('');
    expect(reloadedEnv.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE).toBe('');
    expect(reloadedEnv.TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT).toBe('5');
  });

  it('refuses broad remote binds unless explicitly allowed', () => {
    vi.stubEnv('OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'false');
    expect(() => assertAllowedBind({ host: '0.0.0.0' })).toThrow('all interfaces');

    vi.stubEnv('OPERATOR_CONSOLE_ALLOW_BROAD_BIND', 'true');
    expect(() => assertAllowedBind({ host: '0.0.0.0' })).not.toThrow();
  });

  it('pins the canonical domain, owner, and central projection', () => {
    const config = loadOperatorConsoleConfig({ repoRoot: makeTempDir(), env: consoleEnv() });

    expect(config).toMatchObject({
      publicOrigin: TEST_CONSOLE_CANONICAL_ORIGIN,
      ownerTopomareUserId: TEST_CONSOLE_OWNER_USER_ID,
      sessionProjectionUrl: OPERATOR_CONSOLE_SESSION_URL,
      allowedOrigins: [TEST_CONSOLE_CANONICAL_ORIGIN]
    });
    expect(() => loadOperatorConsoleConfig({
      repoRoot: makeTempDir(),
      env: consoleEnv({ TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'https://console.example.invalid' })
    })).toThrow();
    expect(() => loadOperatorConsoleConfig({
      repoRoot: makeTempDir(),
      env: consoleEnv({ TOPOMARE_OPERATOR_CONSOLE_ORIGIN: 'http://wabp.topomare.de' })
    })).toThrow();

    for (const sessionUrl of [
      'https://topomare-central-api:3200/v1/integrations/operator-console/session',
      'http://topomare-central-api/v1/integrations/operator-console/session',
      'http://topomare-central-api:3201/v1/integrations/operator-console/session',
      'http://127.0.0.1:3200/v1/integrations/operator-console/session',
      'http://topomare-central-api:3200/v1/integrations/operator-console/session?fallback=1',
      'http://topomare-central-api:3200/v1/auth/login'
    ]) {
      expect(() => loadOperatorConsoleConfig({
        repoRoot: makeTempDir(),
        env: consoleEnv({ TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: sessionUrl })
      })).toThrow();
    }
  });

  it('accepts an optional exact machine reader runtime pin and disables an empty pin', () => {
    const repoRoot = makeTempDir();
    expect(loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() }).machineReadRuntimeBindingId).toBeUndefined();
    expect(loadOperatorConsoleConfig({ repoRoot, env: consoleEnv({ WABP_MACHINE_READ_RUNTIME_BINDING_ID: '' }) }).machineReadRuntimeBindingId).toBeUndefined();
    expect(loadOperatorConsoleConfig({ repoRoot, env: consoleEnv({ WABP_MACHINE_READ_RUNTIME_BINDING_ID: ' runtime-1 ' }) }).machineReadRuntimeBindingId).toBe('runtime-1');
    expect(() => loadOperatorConsoleConfig({ repoRoot, env: consoleEnv({ WABP_MACHINE_READ_RUNTIME_BINDING_ID: 'x'.repeat(201) }) })).toThrow();
  });

  it('accepts centrally projected sessions only on the canonical host', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      pluginPages: { moduleManifests: vi.fn(async () => []) }
    });

    const manifestFrom = (origin: string) => server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: authenticatedRequestHeaders(origin)
    });
    const canonicalResponse = await manifestFrom(TEST_CONSOLE_CANONICAL_ORIGIN);
    const tailscaleResponse = await manifestFrom(TEST_CONSOLE_TAILSCALE_ORIGIN);
    const hostileResponse = await manifestFrom(`${TEST_CONSOLE_CANONICAL_ORIGIN}.evil.example`);
    await server.close();

    expect(canonicalResponse.statusCode).toBe(200);
    expect(tailscaleResponse.statusCode).toBe(400);
    expect(hostileResponse.statusCode).toBe(400);
    expect(hostileResponse.json()).toEqual({ error: 'Untrusted request host.' });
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
    const operationsTabs = manifest.modules.flatMap(module => module.pages)
      .filter(page => page.workspace?.id === 'operations' && !page.navHidden)
      .sort((left, right) => left.order - right.order);
    expect(operationsTabs.find(page => page.id === 'work-queues')?.contextPicker).toBe('account');
    expect(operationsTabs.map(page => page.navLabel)).toEqual(['Attention', 'Work queues', 'Activity', 'Diagnostics', 'Archive management', 'Statistics']);
    const withDevices = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules({ primaryDevice: true, dovecote: true })).manifest(config)
      .modules.flatMap(module => module.pages).filter(page => page.workspace?.id === 'accounts' && !page.navHidden);
    expect(withDevices.find(page => page.id === 'primary-device')).toMatchObject({ renderer: 'primaryDevice', navLabel: 'Device pool' });
    expect(withDevices.find(page => page.id === 'dovecote')).toMatchObject({ renderer: 'dovecote', navLabel: 'Number inventory' });
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).toEqual([
      'operator-overview',
      'operator-statistics',
      'operator-notifications',
      'operator-activity',
      'work-queues',
      'ai-routing',
      'platform-messages',
      'platform-language',
      'chat-archive',
      'archive-settings',
      'archive-management',
      'profile-replies',
      'language-packs',
      'whatsapp-accounts-providers',
      'group-control-traffic',
      'container-runtime',
      'primary-device',
      'dovecote',
      'whatsapp-web',
      'scopes',
      'crew-chats',
      'units',
      'crews',
      'groups',
      'access-permissions',
      'access-administration',
      'person-access',
      'plugin-catalog',
      'installed-plugins',
    ]);
    const settingsPages = manifest.modules.flatMap(module => module.pages);
    expect(settingsPages.find(page => page.id === 'scopes')).toMatchObject({
      navLabel: 'Bot Profiles', path: '/settings/bot-profiles', routeAliases: [{ path: '/bot/scopes' }, { path: '/settings/shared-settings' }]
    });
    expect(settingsPages.find(page => page.id === 'groups')).toMatchObject({ renderer: 'groups', navHidden: true });
    expect(settingsPages.find(page => page.id === 'chat-archive')).toMatchObject({
      routeAliases: expect.arrayContaining([{ path: '/bot/people/groups' }]),
      rendererOptions: { conversationPanels: [
        { id: 'chat', label: 'Chat', targets: ['personal', 'group', 'community'] },
        { id: 'settings', label: 'Settings', targets: ['personal', 'group', 'community'] }
      ] }
    });
    expect(settingsPages.find(page => page.id === 'archive-settings')).toMatchObject({ rendererOptions: { archiveView: 'policy' } });
    expect(settingsPages.find(page => page.id === 'archive-management')).toMatchObject({
      path: '/operations/archive', rendererOptions: { archiveView: 'management' }
    });
    const actionIds = manifest.modules.flatMap(module => (module.actions ?? []).map(action => action.id));
    for (const removed of ['group.addGroup', 'group.mode', 'account.setKnownType', 'account.setAccessPlane', 'account.setScopedRole']) {
      expect(actionIds).not.toContain(removed);
    }
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'operator-overview')).toMatchObject({
      title: 'Diagnostics',
      renderer: 'overview',
      apiPath: '/api/v1/operator-console/overview',
      path: '/operator-console/overview',
      mutation: 'none',
      refreshIntervalMs: 10000
    });
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('overview');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('audit-ops');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('command-parity');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('advanced-catalog');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('developer-actions');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('platform-settings');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('database');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('model-providers');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('runtime-policy');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('operator-console-settings');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('app-bootstrap');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('database-settings');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'plugin-catalog')).toMatchObject({
      title: 'WABS',
      description: 'WhatsApp Bot Store. Discover and install plugins.',
      apiPath: '/api/v1/plugin-store',
      path: '/plugins/wabs',
      workspace: { id: 'plugins', label: 'WABS' },
      order: 20
    });
    expect(manifest.modules.flatMap((module) => module.pages).flatMap((page) => page.navGroup ? [page.navGroup.label] : [])).not.toContain('Plugins');
    expect(settingsPages.find(page => page.id === 'installed-plugins')).toMatchObject({
      workspace: { id: 'installation', label: 'Platform' }, navLabel: 'Plugins', path: '/platform/plugins',
      rendererOptions: { installed: true }
    });

    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'platform-remote-access')).toBeUndefined();
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('console-auth-token');

    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'platform-language')).toMatchObject({
      title: 'Fallback language',
      renderer: 'language',
      workspace: { id:'accounts' },
      contextPicker: 'account'
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'whatsapp-web')).toMatchObject({
      title: 'Native UI',
      renderer: 'whatsAppWeb',
      path: '/native-ui',
      workspace: { id:'native-ui', label: 'Native UI' },
      contextPicker: 'account'
    });
    expect(manifest.modules.flatMap((module) => module.pages).filter((page) => page.navGroup?.label === 'Operator Console').map((page) => page.title)).toEqual([]);
    const workspaces = manifest.modules.flatMap(module => module.pages)
      .flatMap(page => !page.navHidden && page.workspace ? [page.workspace] : [])
      .sort((a, b) => a.order - b.order);
    expect([...new Set(workspaces.map(group => group.label))]).toEqual([
      'Chats', 'Bots', 'WABS', 'Accounts & Devices', 'Native UI', 'Platform', 'Operations'
    ]);
    expect(manifest.modules.flatMap(module => module.pages).filter(page => page.navParentId)).toEqual([]);
    expect(manifest.modules.find((module) => module.id === 'container-runtime')?.actions).toEqual([]);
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
    // The courier's archive-policy operation is reached through the shared plugin operation route, not a host action.
    expect(manifest.modules.find((module) => module.id === 'plugins')?.actions?.map((row) => row.id))
      .not.toContain('official.send-group-history.ensureArchivePolicy');
    const scopesModule = manifest.modules.find((module) => module.id === 'scopes');
    expect(scopesModule).toBeTruthy();
    const groupsModule = manifest.modules.find((module) => module.id === 'groups');
    expect(groupsModule?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'group.communityInherit', runtime: 'bot', dangerous: true })
    ]));
    expect(scopesModule?.actions).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'official.community-permanent-member-tag.applyScope' })
    ]));
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'whatsapp-accounts-providers')).toMatchObject({
      title: 'Accounts & Devices',
      navHidden: false,
      accountNavigation: { label: 'Accounts', connectLabel: 'Connect account' },
      apiPath: '/api/v1/accounts',
      renderer: 'whatsAppAccountsProviders',
      rendererOptions: { mode: 'sessions' },
      path: '/platform/whatsapp-accounts-providers',
      workspace: {label:'Accounts & Devices'},
      defaultPage:false,
      refreshIntervalMs: 5000
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'crews')).toMatchObject({
      title: 'Bots', navLabel: 'Roster', workspace: { id: 'bots' }, path: '/bot/crews',
      routeAliases: [{ path: '/bot/scopes/transfer', search: '?tab=move' }]
    });
    // Bot Profiles console (user 12-10): the crew's Chats overview is the landing page; communities have their own.
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'crew-chats')).toMatchObject({
      renderer: 'crewChats', navHidden: true, workspace: { id: 'whatsapp', label: 'Chats' }, path: '/crew/chats', defaultPage: false
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'units')).toMatchObject({
      renderer: 'units', workspace: { id: 'whatsapp' }, path: '/crew/communities'
    });
    expect(manifest.modules.flatMap(module => module.pages).filter(page => page.workspace?.id === 'accounts' && !page.navHidden)
      .map(page => page.id)).toContain('whatsapp-accounts-providers');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'group-control-traffic')).toMatchObject({
      title: 'Sender delivery',
      renderer: 'controls',
      controlFilter: { domains: ['whatsapp-accounts-providers'] },
      rendererOptions: {
        groups: expect.arrayContaining([
          {
            title: 'Read receipts',
            ids: [
              'runtime.transport.readReceipts.groups',
              'runtime.transport.readReceipts.privateChats'
            ]
          }
        ])
      },
      runtimeContext: 'single-required',
      workspace: { id: 'accounts' }
    });
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'group-control-governor-status')).toBeUndefined();
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('whatsapp-sessions');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).not.toContain('providers');
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'accounts')).toBeUndefined();
    expect(manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'groups')).toMatchObject({
      title: 'Groups & Communities',
      apiPath: '/api/v1/groups/tree',
      renderer: 'groups',
      workspace:{id:'whatsapp'},
      refreshIntervalMs: 15000
    });
    const pages = manifest.modules.flatMap((module) => module.pages);
    expect(pages.find((page) => page.id === 'plugin-sideload')).toBeUndefined();
    expect(pages.find((page) => page.id === 'installed-plugins')).toMatchObject({
      routeAliases: [{ path: '/plugins/sideload', search: '?sideload=1' }],
      rendererOptions: { sideload: { apiPath: '/api/v1/plugins/sideload', label: 'Sideload', queryKey: 'sideload' } }
    });
    expect(manifest.modules.find((module) => module.id === 'whatsapp-accounts-providers')?.actions).not.toEqual(expect.arrayContaining([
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
      ...[
        'group.list', 'group.discover', 'group.newScope', 'group.attach', 'group.detach',
        'group.coveragePolicy', 'group.communityInherit'
      ].map((id) => expect.objectContaining({ id, commands: [], status: 'implemented' }))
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
        commands: [],
        status: 'implemented'
      })
    ]));
  });

  it('builds an actionable operator-console overview from runtime, plugin, and audit signals', () => {
    const overview = buildOperatorConsoleOverview({
      database: { ok: true, connected: true, migrated: true },
      launcher: {
        selectedEnvFile: '.env.bot',
        accounts: [{
          whatsAppAccountId: 'account-1',
          displayName: 'Climbing Ops',
          phoneNumber: '+15550001111',
          formattedPhoneNumber: '+1 555 000 1111',
          wid: '15550001111@s.whatsapp.net',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          phoneNumberVerifiedAt: null,
          lastReadyAt: null,
          providerLinks: [{
            providerId: 'whatsmeow',
            providerLabel: 'whatsmeow',
            status: 'MISMATCHED',
            role: 'primary',
            linkedWid: null,
            authStateRef: null,
            lastReadyAt: null,
            lastError: null
          }],
          sessionIds: ['session-1'],
          runtimeBindingId: 'runtime-1',
          envFile: '.env.bot',
          running: false
        }],
        runtimes: [{
          envFile: '.env.bot',
          envPath: '/repo/.env.bot',
          composeInfraMode: 'local',
          whatsAppSessionId: 'session-1',
          runtimeBindingId: 'runtime-1',
          whatsAppAccountId: 'account-1',
          safeBindingId: 'runtime-1',
          safeAccountId: 'account-1',
          appPort: 3101,
          appBaseUrl: 'http://localhost:3101',
          logPath: '/repo/logs/bot.log',
          pidPath: '/repo/tmp/bot.pid',
          whatsAppAccountDisplayName: 'Climbing Ops',
          whatsAppAccountWid: '15550001111@s.whatsapp.net',
          whatsAppAccountPhoneNumber: '+15550001111',
          whatsAppAccountFormattedPhoneNumber: '+1 555 000 1111',
          whatsAppSessionRole: 'primary',
          whatsAppSessionDisplayName: 'Ops phone',
          whatsAppSessionWid: null,
          whatsAppSessionState: 'DISCONNECTED',
          whatsAppSessionLastReadyAt: null,
          runtimeBindingDisplayName: 'Ops bot',
          whatsappSession: {
            authStrategy: 'local',
            whatsAppSessionId: 'session-1',
            runtimeBindingId: 'runtime-1',
            whatsAppAccountId: 'account-1',
            clientId: 'session-1',
            storageScope: 'session',
            localAuthPath: null,
            recommendedLocalAuthPath: null,
            relinkRequired: true,
            message: null
          },
          settings: {
            enableWhatsappRuntime: true,
            startOnOperatorConsoleBoot: true,
            waLinkMethod: 'qr',
            waPairingPhoneNumber: '',
            waPairingCodeShowNotification: false,
            waPairingCodeIntervalMs: 60000,
            envExists: true
          },
          bot: {
            running: false,
            managed: false,
            external: null,
            pid: null,
            task: null,
            startedAt: null,
            exit: null,
            lifecycle: null
          },
          logs: ''
        }],
        sessions: [],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: false,
          requireAuth: true,
          lifecycleActionsAvailable: true,
          logs: ''
        }
      },
      pluginStore: {
        plugins: [
          {
            pluginId: 'official.events',
            name: 'Events',
            installed: true,
            installedVersion: '1.0.0',
            compatible: true,
            updateAvailable: true,
            enabledScopeCount: 2,
            trust: 'OFFICIAL',
            dangerousActions: ['calendar.publish']
          },
          {
            pluginId: 'official.not-installed',
            name: 'Not installed',
            installed: false,
            compatible: true,
            updateAvailable: false,
            enabledScopeCount: 0,
            trust: 'OFFICIAL',
            dangerousActions: ['account.delete']
          }
        ],
        registries: [{ id: 'official', ok: true }],
        skippedRuntimePlugins: []
      },
      auditEvents: [{
        id: 'audit-1',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
        action: 'operator_console.runtime.restart',
        actorDisplayName: 'Operator',
        targetJson: { id: 'runtime-1', label: 'Ops bot' }
      }],
      connections: [{ envFile: '.env.bot', error: 'Bot is stopped.' }]
    });

    expect(overview.overallStatus).toBe('warning');
    expect(overview.summary).toMatchObject({
      totalAccounts: 1,
      totalRuntimes: 1,
      runningRuntimes: 0,
      installedPlugins: 1,
      pluginUpdates: 1
    });
    expect(overview.runtimes[0]).toMatchObject({
      label: 'Ops bot',
      whatsAppAccountLabel: 'Climbing Ops',
      relinkRequired: true,
      lastError: 'Bot is stopped.'
    });
    expect(overview.plugins.rows.map((plugin) => plugin.pluginId)).toEqual(['official.events']);
    expect(overview.incidents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'runtime-stopped-runtime-1',
        title: 'Bot runtime is stopped',
        actions: expect.arrayContaining([
          expect.objectContaining({
            kind: 'request',
            label: 'Start',
            path: '/api/v1/runtimes/.env.bot/start'
          })
        ])
      }),
      expect.objectContaining({
        id: 'plugin-updates',
        actions: [expect.objectContaining({ path: '/platform/plugins' })]
      })
    ]));
    expect(overview.recentActivity[0]).toMatchObject({
      createdAt: '2026-01-02T03:04:05.000Z',
      actorLabel: 'Operator',
      targetLabel: 'Ops bot'
    });
  });

  it('does not offer container lifecycle actions when backend metadata disables them', () => {
    const runtime = {
      envFile: '.env.bot-a',
      runtimeBindingId: 'runtime-a',
      whatsAppSessionId: 'session-a',
      whatsAppAccountId: 'account-a',
      appBaseUrl: 'http://bot-a:3200',
      runtimeBindingDisplayName: 'Runtime A',
      whatsAppSessionDisplayName: null,
      whatsAppSessionState: 'READY',
      whatsAppSessionLastReadyAt: null,
      whatsappSession: { relinkRequired: false },
      bot: { running: false, managed: false, task: null, startedAt: null, exit: null }
    };
    const overview = buildOperatorConsoleOverview({
      database: { ok: true, connected: true, migrated: true },
      launcher: {
        selectedEnvFile: runtime.envFile,
        accounts: [],
        runtimes: [runtime],
        sessions: [],
        launcher: { lifecycleActionsAvailable: false }
      } as never,
      pluginStore: { plugins: [], registries: [], skippedRuntimePlugins: [] },
      auditEvents: [],
      connections: [{ envFile: runtime.envFile, error: 'Bot is stopped.' }]
    });

    expect(overview.runtimes[0]).toMatchObject({ lifecycleActionsAvailable: false });
    expect(overview.incidents.find((incident) => incident.id === 'runtime-stopped-runtime-a')?.actions).toEqual([
      expect.objectContaining({ kind: 'navigate', label: 'Inspect' })
    ]);
  });

  it('shows an authenticated bridge failure instead of reporting the bridge available', () => {
    const runtime = {
      envFile: '.env.bot-a',
      runtimeBindingId: 'runtime-a',
      whatsAppSessionId: 'session-a',
      whatsAppAccountId: 'account-a',
      appBaseUrl: 'http://host.docker.internal:3210',
      runtimeBindingDisplayName: 'Runtime A',
      whatsAppSessionState: 'READY',
      whatsAppSessionLastReadyAt: null,
      whatsappSession: { relinkRequired: false },
      bot: { running: true, managed: false, task: 'health', startedAt: null, exit: null }
    };
    const authError = {
      kind: 'runtime_bridge_auth_failed',
      message: 'Runtime admin actions require BOT_INTERNAL_ADMIN_TOKEN for non-loopback callers.'
    };
    const overview = buildOperatorConsoleOverview({
      database: { ok: true, connected: true, migrated: true },
      launcher: {
        selectedEnvFile: runtime.envFile,
        accounts: [],
        runtimes: [runtime],
        sessions: [],
        launcher: {}
      } as never,
      pluginStore: { plugins: [], registries: [], skippedRuntimePlugins: [] },
      auditEvents: [],
      connections: [{
        envFile: runtime.envFile,
        connection: {
          bridge: {
            healthReachable: true,
            bridgeActionAvailability: 'unavailable',
            lastBridgeError: authError
          },
          runtimeStatus: null,
          runtimeStatusError: authError,
          whatsappSession: runtime.whatsappSession
        } as never
      }]
    });

    expect(overview.summary).toMatchObject({
      runningRuntimes: 1,
      whatsappReadyRuntimes: 0
    });
    expect(overview.health.runtimeBridge).toEqual({ available: 0, unavailable: 1 });
    expect(overview.runtimes[0]).toMatchObject({
      running: true,
      bridgeActionsAvailable: false,
      whatsappReady: null,
      lastError: authError.message
    });
    expect(overview.incidents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'runtime-bridge-unavailable-runtime-a',
        detail: authError.message
      })
    ]));
    expect(overview.incidents.some((incident) => incident.id === 'whatsapp-not-ready-runtime-a')).toBe(false);
  });

  it('does not surface an old lifecycle exit reason after live runtime readiness succeeds', () => {
    const runtime = {
      envFile: '.env.bot-a',
      runtimeBindingId: 'runtime-a',
      whatsAppSessionId: 'session-a',
      whatsAppAccountId: 'account-a',
      appBaseUrl: 'http://host.docker.internal:3210',
      runtimeBindingDisplayName: 'Runtime A',
      whatsAppSessionState: 'READY',
      whatsAppSessionLastReadyAt: null,
      whatsappSession: { relinkRequired: false },
      bot: {
        running: true,
        managed: false,
        task: 'health',
        startedAt: null,
        exit: { reason: 'Bot appears to already be running.', task: 'duplicate-check' }
      }
    };
    const overview = buildOperatorConsoleOverview({
      database: { ok: true, connected: true, migrated: true },
      launcher: {
        selectedEnvFile: runtime.envFile,
        accounts: [],
        runtimes: [runtime],
        sessions: [],
        launcher: {}
      } as never,
      pluginStore: { plugins: [], registries: [], skippedRuntimePlugins: [] },
      auditEvents: [],
      connections: [{
        envFile: runtime.envFile,
        connection: {
          bridge: {
            healthReachable: true,
            bridgeActionAvailability: 'available',
            lastBridgeError: null
          },
          runtimeStatus: runtimeBridgeStatusFixture('session-a', 'runtime-a', 'account-a'),
          runtimeStatusError: null,
          whatsappSession: runtime.whatsappSession
        } as never
      }]
    });

    expect(overview.runtimes[0]).toMatchObject({
      running: true,
      whatsappReady: true,
      bridgeActionsAvailable: true,
      lastError: null
    });
    expect(overview.incidents.filter((incident) => incident.referenceId === 'runtime-a')).toEqual([]);
  });

  it.each(['Harbor Bot', 'Bot de Ensaio'])('prefers the account name %s over phone-shaped runtime labels in the overview', (displayName) => {
    const overview = buildOperatorConsoleOverview({
      database: { ok: true, connected: true, migrated: true },
      launcher: {
        selectedEnvFile: '.env.bot-example',
        accounts: [{
          whatsAppAccountId: 'account-example',
          displayName,
          phoneNumber: '351999000101',
          formattedPhoneNumber: '+351999000101',
          wid: '351999000101@c.us',
          createdAt: '2026-07-22T22:45:23.574Z',
          updatedAt: '2026-07-22T22:45:23.574Z',
          phoneNumberVerifiedAt: null,
          lastReadyAt: '2026-07-22T22:45:23.574Z',
          providerLinks: [{
            providerId: 'whatsmeow',
            providerLabel: 'WhatsApp connection',
            status: 'UNLINKED',
            role: 'primary',
            linkedWid: null,
            authStateRef: null,
            lastReadyAt: '2026-07-22T16:53:12.952Z',
            lastError: null
          }],
          sessionIds: ['wa-link-phone'],
          runtimeBindingId: 'bot-wa-351999000101',
          envFile: '.env.bot-example',
          running: false
        }],
        runtimes: [{
          envFile: '.env.bot-example',
          envPath: '/repo/.env.bot-example',
          composeInfraMode: 'local',
          whatsAppSessionId: 'wa-link-phone',
          runtimeBindingId: 'bot-wa-351999000101',
          whatsAppAccountId: 'account-example',
          safeBindingId: 'bot-wa-351999000101',
          safeAccountId: 'account-example',
          appPort: 3201,
          appBaseUrl: 'http://localhost:3201',
          logPath: '/repo/logs/bot.log',
          pidPath: '/repo/tmp/bot.pid',
          whatsAppAccountDisplayName: displayName,
          whatsAppAccountWid: '351999000101@c.us',
          whatsAppAccountPhoneNumber: '351999000101',
          whatsAppAccountFormattedPhoneNumber: '+351999000101',
          whatsAppSessionRole: 'primary',
          whatsAppSessionDisplayName: '+351999000101',
          whatsAppSessionWid: '351999000101@c.us',
          whatsAppSessionState: 'READY',
          whatsAppSessionLastReadyAt: '2026-07-22T22:45:23.574Z',
          runtimeBindingDisplayName: '+351999000101',
          whatsappSession: {
            authStrategy: 'local',
            whatsAppSessionId: 'wa-link-phone',
            runtimeBindingId: 'bot-wa-351999000101',
            whatsAppAccountId: 'account-example',
            clientId: 'wa-link-phone',
            storageScope: 'session',
            localAuthPath: null,
            recommendedLocalAuthPath: null,
            relinkRequired: false,
            message: null
          },
          settings: {
            enableWhatsappRuntime: true,
            startOnOperatorConsoleBoot: false,
            waLinkMethod: 'qr',
            waPairingPhoneNumber: '',
            waPairingCodeShowNotification: false,
            waPairingCodeIntervalMs: 60000,
            envExists: true
          },
          bot: {
            running: false,
            managed: false,
            external: null,
            pid: null,
            task: null,
            startedAt: null,
            exit: null,
            lifecycle: null
          },
          logs: ''
        }],
        sessions: [],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: false,
          requireAuth: true,
          lifecycleActionsAvailable: true,
          logs: ''
        }
      },
      pluginStore: { plugins: [], registries: [], skippedRuntimePlugins: [] },
      auditEvents: [{
        id: 'audit-phone-label',
        createdAt: new Date('2026-07-22T22:46:00.000Z'),
        action: 'operator_console.account.inspect',
        actorDisplayName: 'Operator',
        targetJson: {
          displayName: '+351999000101',
          principalDisplayName: displayName,
          principalWid: '351999000101@c.us'
        }
      }],
      connections: []
    });

    expect(overview.runtimes[0]).toMatchObject({
      label: displayName,
      whatsAppAccountLabel: displayName
    });
    expect(overview.incidents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        primaryLabel: displayName,
        detail: `${displayName} is configured but not running.`
      })
    ]));
    expect(overview.incidents.some((incident) => incident.id.startsWith('provider-'))).toBe(false);
    expect(overview.recentActivity[0]?.targetLabel).toBe(displayName);
  });

  it('serves the operator-console manifest only with the central owner session', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never),
      pluginPages: { moduleManifests: vi.fn(async () => []) }
    });

    const unauthenticated = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: { host: 'wabp.topomare.de' }
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: await authenticatedHeaders(server)
    });
    await server.close();

    expect(unauthenticated.statusCode).toBe(401);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      product: { name: 'WABP' },
      modules: expect.arrayContaining([
        expect.objectContaining({ id: 'whatsapp-accounts-providers' })
      ])
    });
    const moduleIds = response.json().modules.map((module: { id: string }) => module.id);
    expect(moduleIds).toEqual(expect.arrayContaining([
      'operator-overview',
      'platform-settings',
      'container-runtime',
      'whatsapp-accounts-providers'
    ]));
    expect(moduleIds).not.toContain('overview');
    expect(moduleIds).not.toContain('audit-ops');
    expect(moduleIds).not.toContain('command-parity');
    expect(moduleIds).not.toContain('advanced-catalog');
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never),
      pluginPages: { moduleManifests: vi.fn(async () => []) }
    });

    const current = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: {
        ...await authenticatedHeaders(server),
        'x-operator-console-frontend-build-id': 'current-build'
      }
    });
    const stale = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: {
        ...await authenticatedHeaders(server),
        'x-operator-console-frontend-build-id': 'old-build'
      }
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

  it('hydrates installed plugin pages only through the authenticated manifest', async () => {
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      controlCatalog: new ControlCatalogService(config, controlCatalogDb() as never),
      pluginPages: { moduleManifests: vi.fn(async () => [pluginModule]) }
    });

    const unauthenticatedManifest = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: { host: 'wabp.topomare.de' }
    });
    const manifest = await server.inject({
      method: 'GET',
      url: '/api/v1/operator-console/manifest',
      headers: await authenticatedHeaders(server)
    });
    await server.close();

    expect(unauthenticatedManifest.statusCode).toBe(401);
    expect(manifest.statusCode).toBe(200);
    expect(manifest.json().modules).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'plugin:vendor.plugin',
        pages: [expect.objectContaining({ id: 'vendor.plugin.status', renderer: 'workbench' })]
      })
    ]));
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const loginResponse = await server.inject({ method: 'GET', url: '/login', headers: { host: 'wabp.topomare.de' } });
    const shellResponse = await server.inject({ method: 'GET', url: '/', headers: { host: 'wabp.topomare.de' } });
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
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
    expect(controls.find((control) => control.id === 'plugin.official.community-events.timezone')).toBeUndefined();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.openai.apiKey')).toBeUndefined();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.anthropic.apiKey')).toBeUndefined();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.google.apiKey')).toBeUndefined();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.openrouter.apiKey')).toBeUndefined();
    expect(controls.find((control) => control.id === 'botSetting.modelCredentials.ollama.apiKey')).toBeUndefined();
    expect(catalogBody.actions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'compose.bot.restart' })]));
    expect(search.statusCode).toBe(200);
    expect(search.json().actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'compose.bot.restart' })
    ]));
  });

  it('rejects independent plugin timezone edits now governed by the scope clock', async () => {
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
    })).rejects.toThrow('Unknown operator-console control');
  });

  it('audits changed control PATCHes with descriptor metadata and omits submitted values', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const auditOperatorConsoleControlChange = vi.fn(async () => undefined);
    const control = {
      descriptor: {
        id: 'botSetting.privateCredential',
        plane: 'db-bot-setting',
        storage: { kind: 'bot-setting', key: 'privateCredential' },
        auditAction: 'operator_console.bot_setting.update',
        sensitivity: { sensitive: true, redact: 'configured-state' }
      },
      effectiveValue: { configured: true },
      source: 'db',
      restartRequirement: 'NO_RESTART',
      redacted: true,
      validationWarnings: []
    };
    const patchControlWithResult = vi.fn()
      .mockResolvedValueOnce({
        control,
        changed: true,
        auditContext: { clear: false, runtimeBindingId: 'runtime-1', scopeId: 'scope-1' }
      })
      .mockResolvedValueOnce({
        control,
        changed: false,
        auditContext: { clear: false, runtimeBindingId: 'runtime-1', scopeId: 'scope-1' }
      });
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: { auditOperatorConsoleControlChange } as never,
      controlCatalog: { patchControlWithResult } as never
    });
    const headers = await authenticatedHeaders(server);
    const payload = {
      value: 'must-never-enter-audit-data',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1'
    };

    const changed = await server.inject({
      method: 'PATCH',
      url: '/api/v1/operator-console/controls/botSetting.privateCredential',
      headers,
      payload
    });
    const repeated = await server.inject({
      method: 'PATCH',
      url: '/api/v1/operator-console/controls/botSetting.privateCredential',
      headers,
      payload
    });
    await server.close();

    expect(changed.statusCode).toBe(200);
    expect(repeated.statusCode).toBe(200);
    expect(auditOperatorConsoleControlChange).toHaveBeenCalledOnce();
    expect(auditOperatorConsoleControlChange).toHaveBeenCalledWith({
      auditAction: 'operator_console.bot_setting.update',
      controlId: 'botSetting.privateCredential',
      plane: 'db-bot-setting',
      storageKind: 'bot-setting',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      clear: false,
      sensitive: true
    });
    expect(JSON.stringify(auditOperatorConsoleControlChange.mock.calls)).not.toContain('must-never-enter-audit-data');
  });

  it('registers official events profile permissions when event profile config is patched', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    let pluginInstance: unknown;
    const permissionUpsert = vi.fn(async () => ({}));
    let finishFirstRecovery: (() => void) | undefined;
    const firstRecovery = new Promise<void>((resolve) => {
      finishFirstRecovery = resolve;
    });
    const runPluginConfigurationAction = vi.fn()
      .mockImplementationOnce(async () => firstRecovery)
      .mockResolvedValue({ ok: true });
    const translationProvider = { name: 'test', translateBatch: vi.fn(async (input: import('../src/platform/i18n/languagePackTranslation').TranslationProviderInput) =>
      input.entries.map(entry => ({ namespace: entry.namespace, key: entry.key, translated: `Translated: ${entry.source}`, warnings: [] }))) };
    const db = {
      $queryRaw: vi.fn(async () => []),
      languagePackInstallation: { findMany: vi.fn(async () => []) },
      localePreference: { findUnique: vi.fn(async () => null) },
      pluginInstallation: {
        findMany: vi.fn(async () => [{
          ...officialPluginInstallation('official.community-events')
        }])
      },
      runtimeBinding: {
        findUnique: vi.fn(async () => ({
          id: 'runtime-1',
          whatsAppSessionId: 'session-1',
          whatsAppAccountId: 'account-1',
          envFile: null,
          appPort: null,
          appBaseUrl: null
        }))
      },
      botProfile: {
        findFirst: vi.fn(async () => ({ id: 'scope-1', whatsAppAccountId: 'account-1', parentScopeId: null, timezone: 'Europe/Lisbon' }))
      },
      pluginInstance: {
        findUnique: vi.fn(async () => structuredClone(pluginInstance)),
        create: vi.fn(async (input) => {
          pluginInstance = { id: 'fixture-plugin-instance', configJson: input.data.configJson,
            enabled: input.data.enabled, updatedAt: new Date('2026-07-01T00:00:00.000Z') };
          return pluginInstance;
        }),
        updateMany: vi.fn(async (input) => {
          const current = pluginInstance as { id: string; updatedAt: Date; configJson: unknown } | undefined;
          if (!current || current.id !== input.where.id || current.updatedAt.getTime() !== input.where.updatedAt.getTime()) return { count: 0 };
          pluginInstance = { ...current, configJson: input.data.configJson, updatedAt: new Date(current.updatedAt.getTime() + 1) };
          return { count: 1 };
        }),
        upsert: vi.fn(async (input) => {
          pluginInstance = {
            id: 'fixture-plugin-instance',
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
    const service = new ControlCatalogService(config, db as never, undefined, {
      translationProvider,
      operations: {
        commandInventory: vi.fn(async () => []),
        runPluginConfigurationAction
      } as never,
      // No wait for quiet here: this test is about one run at a time and the run that follows it.
      configurationActionQuietMs: 0,
      configurationActionMaxWaitMs: 0
    });
    const eventProfiles = [{
      id: 'night-climb',
      label: 'Night Climb',
      permissionSuffix: 'night-climb',
      allowScopeMemberCreation: false,
      announcementGroupWid: '',
      optionalPromptSuffix: '',
      startsAtDateQuestionKey: 'startDate',
      startsAtTimeQuestionKey: 'startTime',
      startTimeAgreement: {
        enabled: false,
        voterDisclosure: 'named',
        bandVotingWindowMinutes: 45,
        exactTimeVotingWindowMinutes: 20
      },
      location: {
        source: 'question',
        questionKey: 'place'
      },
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
        cleanupOffsetHoursAfterEnd: 48
      },
      eventGroupHint: {
        template: '{creatorDisplayName} created {groupDisplayName}. Tap this link to join: {groupJoinUrl}',
        sendForUnplannedEvents: true,
        sendForPlannedEvents: false,
        sendForAdoptedEvents: false
      },
      calendar: {
        calendarId: 'events',
        durationMinutes: 120
      }
    }];

    const response = await service.patchControl('plugin.official.community-events.eventProfiles', {
      value: eventProfiles,
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1'
    });

    const expectedProfile = eventProfiles[0]!;
    expect(resolveLocalizedTextTree(response.effectiveValue, 'en')).toEqual([{
      ...expectedProfile,
      textVersion: 1,
      startTimeAgreement: {
        enabled: false,
        voterDisclosure: 'named',
        bandVotingWindowMinutes: 45,
        exactTimeVotingWindowMinutes: 20,
        candidateTimes: {
          morning: ['06:00', '06:30', '07:00', '07:30', '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30'],
          afternoon: ['12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30'],
          evening: ['18:00', '18:30', '19:00', '19:30', '20:00', '20:30', '21:00', '21:30', '22:00', '22:30', '23:00', '23:30']
        }
      },
      eventEditAnnouncement: {
        enabled: false,
        template: DEFAULT_EVENT_EDIT_ANNOUNCEMENT_TEMPLATE
      },
      calendar: {
        ...expectedProfile.calendar,
        hint: {
          enabled: false,
          template: DEFAULT_EVENT_CALENDAR_HINT_TEMPLATE
        }
      },
      weather: {
        enabled: false,
        sendOnPollClose: true,
        sendDaily: false,
        sendAtLocalTime: '07:00',
        template: DEFAULT_EVENT_WEATHER_TEMPLATE
      }
    }]);
    expect(permissionUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: 'events.create.night-climb' },
      create: expect.objectContaining({ action: 'events.create.night-climb' })
    }));
    expect(db.pluginInstance.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        configJson: expect.objectContaining({
          eventProfiles: [expect.objectContaining({ permissionSuffix: 'night-climb' })]
        })
      })
    }));

    await service.patchControl('plugin.official.community-events.eventProfiles', {
      value: [{ ...eventProfiles[0], label: 'Night Climb Updated' }],
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1'
    });
    expect(runPluginConfigurationAction).toHaveBeenCalledTimes(1);

    finishFirstRecovery?.();
    await vi.waitFor(() => expect(runPluginConfigurationAction).toHaveBeenCalledTimes(2));
    const fieldEdit = { runtimeBindingId: 'runtime-1', scopeId: 'scope-1', fieldPath: [0, 'label', '$text', 'en'], expectedValue: 'Night Climb Updated', value: 'Saved field edit' };
    await service.patchControl('plugin.official.community-events.eventProfiles', fieldEdit);
    await expect(service.patchControl('plugin.official.community-events.eventProfiles', { ...fieldEdit, value: 'Stale edit' })).rejects.toThrow('edited elsewhere');
    await expect(service.patchControl('plugin.official.community-events.eventProfiles', { ...fieldEdit, fieldPath: ['__proto__', 'polluted'] })).rejects.toThrow();
    const controlId = 'plugin.official.community-events.eventProfiles';
    const scope = { runtimeBindingId: 'runtime-1', scopeId: 'scope-1' };
    const label = () => (pluginInstance as { configJson: { eventProfiles: Array<{ label: { $text: Record<string, string> } }> } }).configJson.eventProfiles[0]!.label.$text;
    // 12-09: saves never wait for the AI. Translations follow from the background queue once editing pauses.
    expect(translationProvider.translateBatch).not.toHaveBeenCalled();
    expect(label().en).toBe('Saved field edit');
    expect(label()['pt-PT']).not.toBe('Translated: Saved field edit');
    expect((await service.textTranslationStatus(controlId, scope)).pending).toBeGreaterThan(0);
    await service.flushTextTranslation(controlId, scope);
    await service.runDueTextTranslations();
    expect(label()['pt-PT']).toBe('Translated: Saved field edit');
    expect(await service.textTranslationStatus(controlId, scope)).toMatchObject({ pending: 0, attempts: 0 });
    // A failing AI no longer loses the save: the text is stored, the old translation stays and the translation retries.
    translationProvider.translateBatch.mockRejectedValueOnce(new Error('provider unavailable'));
    await service.patchControl(controlId, { ...fieldEdit, expectedValue: 'Saved field edit', value: 'Kept while the AI fails' });
    await service.flushTextTranslation(controlId, scope);
    await service.runDueTextTranslations();
    expect(label()).toMatchObject({ en: 'Kept while the AI fails', 'pt-PT': 'Translated: Saved field edit' });
    expect(await service.textTranslationStatus(controlId, scope)).toMatchObject({ pending: 1, attempts: 1, lastError: 'No AI account translated it to pt-PT.' });
    // A translation stored in the background is not a conflict for an editor that still shows the older one.
    const shown = structuredClone((await service.controlValue(controlId, scope)).effectiveValue) as Array<{ label: { $text: Record<string, string> } }>;
    shown[0]!.label.$text['pt-PT'] = 'Older generated translation';
    await service.patchControl(controlId, { ...scope, value: shown, expectedValue: shown });
    expect(label()).toMatchObject({ en: 'Kept while the AI fails', 'pt-PT': 'Translated: Saved field edit' });
    service.stopBackgroundWork();
    pluginInstance = undefined;
    const initial = await service.controlValue('plugin.official.community-events.eventProfiles', { runtimeBindingId: 'runtime-1', scopeId: 'scope-1' });
    const initialLabel = (initial.effectiveValue as Array<{ label: { $text: Record<string, string> } }>)[0]!.label.$text.en;
    await service.patchControl('plugin.official.community-events.eventProfiles', { ...fieldEdit, expectedValue: initialLabel, value: 'First saved label' });
    expect((pluginInstance as unknown as { configJson: { eventProfiles: Array<{ label: { $text: Record<string, string> } }> } }).configJson.eventProfiles[0]!.label.$text.en).toBe('First saved label');
  }, 30_000);

  it('serves container runtime account bot state from runtime metadata', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const runtimeState = {
      runtime: 'docker-compose',
      accounts: [
        {
          whatsAppAccountId: 'account-1',
          label: 'Main account',
          runtime: {
            runtimeBindingId: 'runtime-1',
            envFile: '.env.account-1',
            status: 'running',
            bot: { running: true }
          }
        }
      ],
      counts: { total: 1, configured: 1, running: 1 }
    };
    const accountRuntimes = {
      containerRuntimeState: vi.fn(async () => runtimeState)
    };
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: accountRuntimes as never,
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
      accounts: [
        expect.objectContaining({
          whatsAppAccountId: 'account-1',
          label: 'Main account',
          runtime: expect.objectContaining({
            runtimeBindingId: 'runtime-1',
            status: 'running'
          })
        })
      ],
      counts: { total: 1, configured: 1, running: 1 }
    });
    expect(accountRuntimes.containerRuntimeState).toHaveBeenCalledOnce();
  });

  it('does not expose retired remote-access or traffic-status APIs', async () => {
    const config = loadOperatorConsoleConfig({ repoRoot: makeTempDir(), env: consoleEnv() });
    const server = createOperatorConsoleServer({ config, auth: testOperatorConsoleAuth(config), registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()), accountRuntimes: {} as never, operations: {} as never });
    for (const url of ['/api/v1/platform-settings/remote-access', '/api/v1/platform-settings/tailscale-access', '/api/v1/group-control-governor/status']) {
      expect((await server.inject({ method: 'GET', url, headers: authenticatedRequestHeaders() })).statusCode).toBe(404);
    }
    await server.close();
  });

  it('serves WhatsApp connection status through the module route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const accountRuntimes = {
      whatsappConnectionStatus: vi.fn(async (envFile = '.env') => ({
        envFile,
        whatsAppAccountId: envFile === '.env.bot-a' ? 'bot-a' : 'docker-local',
        appBaseUrl: 'http://bot:3000',
        runtimeStatus: {
          ok: true,
          runtime: 'hybrid',
          transport: hybridFeatureTransportStatus(),
          whatsAppSessionId: 'wa-account',
          runtimeBindingId: envFile === '.env.bot-a' ? 'binding-a' : 'binding-local',
          whatsAppAccountId: envFile === '.env.bot-a' ? 'bot-a' : 'docker-local',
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
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: accountRuntimes as never,
      operations: {} as never
    });

    const headers = await authenticatedHeaders(server);
    const [response, instanceResponse] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/whatsapp-sessions/connection', headers }),
      server.inject({ method: 'GET', url: '/api/v1/runtimes/.env.bot-a/whatsapp-connection', headers })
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
      whatsAppAccountId: 'bot-a',
      runtimeStatus: { whatsAppAccountId: 'bot-a' }
    });
    expect(accountRuntimes.whatsappConnectionStatus).toHaveBeenCalledWith();
    expect(accountRuntimes.whatsappConnectionStatus).toHaveBeenCalledWith('.env.bot-a');
  });

  it('requests transport pairing codes through the selected runtime bridge', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const accountRuntimes = {
      runtimeState: vi.fn(async (envFile: string) => ({
        envFile,
        runtimeBindingId: 'binding-a'
      }))
    };
    const operations = {
      executeOperatorConsoleAction: vi.fn(async (actionId: string, body: unknown) => ({ ok: true, actionId, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: accountRuntimes as never,
      operations: operations as never
    });

    const headers = await authenticatedHeaders(server);
    const [whatsmeowResponse, webResponse, qrResponse, ...baileysResponses] = await Promise.all([
      server.inject({
        method: 'POST',
        url: '/api/v1/runtimes/.env.bot-a/transport/whatsmeow/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 111' }
      }),
      server.inject({
        method: 'POST',
        url: '/api/v1/runtimes/.env.bot-a/transport/web/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 222' }
      }),
      server.inject({
        method: 'POST',
        url: '/api/v1/runtimes/.env.bot-a/transport/web/qr',
        headers
      }),
      // Baileys is no bot transport any more: the console neither pairs, starts nor unlinks it.
      server.inject({
        method: 'POST',
        url: '/api/v1/runtimes/.env.bot-a/transport/baileys/pairing-code',
        headers,
        payload: { phoneNumber: '+351 999 000 333' }
      }),
      server.inject({ method: 'POST', url: '/api/v1/runtimes/.env.bot-a/transport/baileys/qr', headers }),
      server.inject({ method: 'DELETE', url: '/api/v1/runtimes/.env.bot-a/transport/baileys', headers, payload: { confirm: true } })
    ]);
    await server.close();

    expect(whatsmeowResponse.statusCode).toBe(200);
    expect(webResponse.statusCode).toBe(200);
    expect(qrResponse.statusCode).toBe(200);
    expect(baileysResponses.map((response) => response.statusCode)).toEqual([400, 400, 400]);
    expect(operations.executeOperatorConsoleAction).toHaveBeenCalledTimes(3);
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

  it('serves chat archive HTML and media inline while downloads remain attachments', async () => {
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
        disposition: query.disposition === 'inline' ? 'inline' : 'attachment',
        coverage: {
          completeness: 'partial',
          totalMessageCount: 75,
          includedMessageCount: 50,
          omittedMessageCount: 25
        }
      })),
      chatArchiveMediaDownload: vi.fn(async (query: Record<string, string | undefined>) => ({
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('photo'),
        disposition: query.disposition === 'inline' ? 'inline' : 'attachment'
      })),
      chatArchiveMessages: vi.fn(async () => ({
        items: [],
        pageInfo: { pageSize: 50, returnedCount: 0, hasNextPage: false, nextCursor: null }
      })),
      chatArchiveMessageDetail: vi.fn(async (query: Record<string, string | undefined>) => ({
        searchDocumentId: query.searchDocumentId,
        bodyText: 'Complete body'
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: {} as never,
      operations: operations as never
    });

    const headers = await authenticatedHeaders(server);
    const [view, download, mediaView, mediaDownload, transcriptPage, crossChatSearch, messageDetail] = await Promise.all([
      server.inject({ method: 'GET', url: '/api/v1/chat/archive-export?chatId=123@g.us&format=html&disposition=inline', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive-export?chatId=123@g.us&format=html', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive/media/media-1/download?runtimeBindingId=binding-a&disposition=inline', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive/media/media-1/download?runtimeBindingId=binding-a', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive/messages?runtimeBindingId=binding-a&chatId=123%40g.us&pageSize=50', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive/messages?runtimeBindingId=binding-a&query=incident%20report&pageSize=25', headers }),
      server.inject({ method: 'GET', url: '/api/v1/chat/archive/messages/search%20%2F%20one?runtimeBindingId=binding-a&chatId=123%40g.us', headers })
    ]);
    await server.close();

    expect(view.statusCode).toBe(200);
    expect(view.headers['content-disposition']).toBe('inline; filename="archive.html"');
    expect(view.headers['content-security-policy']).toContain("default-src 'none'");
    expect(view.headers['content-security-policy']).toContain(
      `script-src 'sha256-${CHAT_ARCHIVE_HTML_ENHANCEMENT_HASH}'`
    );
    expect(view.headers['content-security-policy']).toContain("script-src-attr 'none'");
    expect(view.headers['content-security-policy']).toContain("connect-src 'none'");
    expect(view.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(view.headers['x-content-type-options']).toBe('nosniff');
    expect(view.headers['referrer-policy']).toBe('no-referrer');
    expect(view.headers['x-archive-completeness']).toBe('partial');
    expect(view.headers['x-archive-total-messages']).toBe('75');
    expect(view.headers['x-archive-included-messages']).toBe('50');
    expect(view.headers['x-archive-omitted-messages']).toBe('25');
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-disposition']).toBe('attachment; filename="archive.html"');
    expect(mediaView.statusCode).toBe(200);
    expect(mediaView.headers['content-disposition']).toBe('inline; filename="photo.jpg"');
    expect(mediaView.headers['x-content-type-options']).toBe('nosniff');
    expect(mediaView.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(mediaView.headers['referrer-policy']).toBe('no-referrer');
    expect(mediaDownload.statusCode).toBe(200);
    expect(mediaDownload.headers['content-disposition']).toBe('attachment; filename="photo.jpg"');
    expect(transcriptPage.statusCode).toBe(200);
    expect(crossChatSearch.statusCode).toBe(200);
    expect(messageDetail.statusCode).toBe(200);
    expect(operations.chatArchiveExport).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'inline' }));
    expect(operations.chatArchiveMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      mediaId: 'media-1',
      runtimeBindingId: 'binding-a',
      disposition: 'inline'
    }));
    expect(operations.chatArchiveMessages).toHaveBeenCalledWith(expect.objectContaining({
      runtimeBindingId: 'binding-a',
      chatId: '123@g.us',
      pageSize: '50'
    }));
    expect(operations.chatArchiveMessages).toHaveBeenCalledWith(expect.objectContaining({
      runtimeBindingId: 'binding-a',
      query: 'incident report',
      pageSize: '25'
    }));
    expect(operations.chatArchiveMessageDetail).toHaveBeenCalledWith(expect.objectContaining({
      runtimeBindingId: 'binding-a',
      chatId: '123@g.us',
      searchDocumentId: 'search / one'
    }));
  });

  it('links inline HTML media through encoded same-origin URLs and validates media disposition', async () => {
    const operations = new OperatorConsoleOperationsService(
      {} as never,
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' })
    );
    const archive = {
      getMediaDownload: vi.fn(async (mediaId: string) => ({
        media: mediaId === 'active-media'
          ? { filename: 'archive.html', mimeType: 'text/html; charset=utf-8' }
          : { filename: 'photo.jpg', mimeType: 'image/jpeg' },
        chatId: 'group@g.us',
        buffer: Buffer.from(mediaId === 'active-media' ? '<script>alert(1)</script>' : 'photo')
      }))
    };
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<{ runtimeBindingId: string }>;
      chatArchiveForRuntime(context: unknown): typeof archive;
      chatArchiveAccessForRuntime(context: unknown): unknown;
    };
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({
      runtimeBindingId: 'binding / ?&'
    });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue(archive);
    vi.spyOn(internals, 'chatArchiveAccessForRuntime').mockReturnValue({});
    const exportChat = vi.spyOn(ChatArchiveExportService.prototype, 'exportChat')
      .mockImplementation(async (input) => ({
        filename: `archive.${input.format}`,
        mimeType: input.format === 'html' ? 'text/html; charset=utf-8' : 'application/pdf',
        buffer: Buffer.from('archive'),
        messageCount: 1,
        chatTitle: 'Principal',
        format: input.format ?? 'pdf'
      }));

    const inline = await operations.chatArchiveExport({
      runtimeBindingId: 'requested-binding',
      chatId: 'group@g.us',
      format: 'html',
      disposition: 'inline'
    });
    const attachment = await operations.chatArchiveExport({
      runtimeBindingId: 'requested-binding',
      chatId: 'group@g.us',
      format: 'html',
      disposition: 'attachment'
    });
    const inlinePdf = await operations.chatArchiveExport({
      runtimeBindingId: 'requested-binding',
      chatId: 'group@g.us',
      format: 'pdf',
      disposition: 'inline'
    });
    await operations.chatArchiveExport({
      runtimeBindingId: 'requested-binding',
      chatId: 'group@g.us',
      format: 'json',
      maxMessages: '5000',
      overflowStrategy: 'truncate_oldest'
    });

    const inlineInput = exportChat.mock.calls[0]?.[0] as {
      linkedMediaUrlForId?: ((mediaId: string) => string) | undefined;
    };
    expect(inline.disposition).toBe('inline');
    expect(inlineInput.linkedMediaUrlForId?.('media / ?# ü')).toBe(
      '/api/v1/chat/archive/media/media%20%2F%20%3F%23%20%C3%BC/download?runtimeBindingId=binding+%2F+%3F%26&disposition=inline'
    );
    expect(exportChat.mock.calls[1]?.[0]).not.toHaveProperty('linkedMediaUrlForId');
    expect(exportChat.mock.calls[2]?.[0]).not.toHaveProperty('linkedMediaUrlForId');
    expect(exportChat.mock.calls[3]?.[0]).toMatchObject({
      maxMessages: 5000,
      overflowStrategy: 'truncate_oldest'
    });
    expect(attachment.disposition).toBe('attachment');
    expect(inlinePdf.disposition).toBe('attachment');

    await expect(operations.chatArchiveMediaDownload({
      runtimeBindingId: 'requested-binding',
      mediaId: 'media-1',
      disposition: 'inline'
    })).resolves.toMatchObject({ disposition: 'inline', filename: 'photo.jpg' });
    await expect(operations.chatArchiveMediaDownload({
      runtimeBindingId: 'requested-binding',
      mediaId: 'media-1'
    })).resolves.toMatchObject({ disposition: 'attachment', filename: 'photo.jpg' });
    await expect(operations.chatArchiveMediaDownload({
      runtimeBindingId: 'requested-binding',
      mediaId: 'active-media',
      disposition: 'inline'
    })).resolves.toMatchObject({
      disposition: 'attachment',
      filename: 'archive.html',
      mimeType: 'application/octet-stream'
    });
    await expect(operations.chatArchiveMediaDownload({
      runtimeBindingId: 'requested-binding',
      mediaId: 'media-1',
      disposition: 'preview'
    })).rejects.toThrow();
    await expect(operations.chatArchiveExport({
      runtimeBindingId: 'requested-binding',
      chatId: 'group@g.us',
      maxMessages: 20_001,
      overflowStrategy: 'truncate_oldest'
    })).rejects.toThrow();
  });

  it('keeps ordinary operator archive exports on the exporter default reject mode', async () => {
    const operations = new OperatorConsoleOperationsService(
      {} as never,
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' })
    );
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<{ runtimeBindingId: string }>;
      chatArchiveForRuntime(context: unknown): unknown;
      chatArchiveAccessForRuntime(context: unknown): unknown;
    };
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({});
    vi.spyOn(internals, 'chatArchiveAccessForRuntime').mockReturnValue({});
    const exportChat = vi.spyOn(ChatArchiveExportService.prototype, 'exportChat').mockResolvedValue({
      filename: 'archive.html',
      mimeType: 'text/html; charset=utf-8',
      buffer: Buffer.from('archive'),
      messageCount: 1,
      chatTitle: 'Principal',
      format: 'html'
    });

    await operations.chatArchiveExport({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      format: 'html'
    });

    expect(exportChat).toHaveBeenCalledWith(expect.objectContaining({
      format: 'html'
    }));
    expect(exportChat.mock.calls[0]?.[0]).not.toHaveProperty('overflowStrategy');
  });

  it('validates paginated archive queries and lazily loads exact message detail', async () => {
    const operations = new OperatorConsoleOperationsService(
      {} as never,
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' })
    );
    const listMessagePage = vi.fn(async () => ({
      items: [{ searchDocumentId: 'search-1', bodyPreview: 'Preview', bodyTruncated: true }],
      pageInfo: {
        pageSize: 75,
        returnedCount: 1,
        asOf: new Date('2026-08-11T12:00:00.000Z'),
        hasNextPage: true,
        nextCursor: 'next-cursor',
        hasPreviousPage: false,
        previousCursor: null,
        byteLimitReached: false
      }
    }));
    const getMessageDetail = vi.fn(async () => ({
      searchDocumentId: 'search-1',
      chatId: 'group@g.us',
      bodyText: 'Complete message body'
    }));
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<{ runtimeBindingId: string }>;
      chatArchiveForRuntime(context: unknown): { listMessagePage: typeof listMessagePage; getMessageDetail: typeof getMessageDetail };
    };
    vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true } as never);
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ listMessagePage, getMessageDetail });

    await expect(operations.chatArchiveMessages({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      query: 'trail plans',
      authorWid: 'member@lid',
      since: '2026-08-01T00:00:00.000Z',
      until: '2026-08-11T00:00:00.000Z',
      pageSize: '75',
      cursor: 'opaque-cursor'
    })).resolves.toMatchObject({
      items: [expect.objectContaining({ searchDocumentId: 'search-1' })],
      pageInfo: { pageSize: 75, hasNextPage: true }
    });
    expect(listMessagePage).toHaveBeenCalledWith({
      order: 'desc',
      chatId: 'group@g.us',
      bodyPreviewCharacters: 420,
      query: 'trail plans',
      authorWid: 'member@lid',
      since: new Date('2026-08-01T00:00:00.000Z'),
      until: new Date('2026-08-11T00:00:00.000Z'),
      pageSize: 75,
      cursor: 'opaque-cursor'
    });

    await expect(operations.chatArchiveMessages({
      runtimeBindingId: 'binding-a',
      query: 'trail plans',
      authorWid: 'member@lid',
      pageSize: '75'
    })).resolves.toMatchObject({
      items: [expect.objectContaining({ searchDocumentId: 'search-1' })]
    });
    expect(listMessagePage).toHaveBeenNthCalledWith(2, {
      order: 'desc',
      bodyPreviewCharacters: 420,
      query: 'trail plans',
      authorWid: 'member@lid',
      pageSize: 75
    });
    await expect(operations.chatArchiveMessages({
      runtimeBindingId: 'binding-a'
    })).rejects.toThrow('Choose a conversation or enter a search query.');

    await expect(operations.chatArchiveMessageDetail({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      searchDocumentId: 'search-1'
    })).resolves.toMatchObject({ bodyText: 'Complete message body' });
    expect(getMessageDetail).toHaveBeenCalledWith({ chatId: 'group@g.us', searchDocumentId: 'search-1' });
    await expect(operations.chatArchiveMessages({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      pageSize: 101
    })).rejects.toThrow();
    await expect(operations.chatArchiveMessages({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      unexpected: true
    })).rejects.toThrow();
    await expect(operations.chatArchiveMessageDetail({
      runtimeBindingId: 'binding-a',
      chatId: 'group@g.us',
      searchDocumentId: 'search-1',
      unexpected: true
    })).rejects.toThrow();
  });

  it('omits retained technical diagnostics from chat archive browse metadata', async () => {
    const operations = new OperatorConsoleOperationsService(
      {} as never,
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' })
    );
    const listChats = vi.fn(async () => [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }]);
    const internals = operations as unknown as {
      resolveRuntimeContext(input: unknown): Promise<{ runtimeBindingId: string }>;
      configForRuntime(context: unknown): Record<string, unknown>;
      runtimeConfigForRuntime(context: unknown): { chatArchivePolicy(config: unknown): Promise<unknown> };
      chatArchiveForRuntime(context: unknown): { listChats: typeof listChats };
      archiveHistoryCandidatesForRuntime(context: unknown): Promise<unknown[]>;
    };
    vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true } as never);
    vi.spyOn(internals, 'resolveRuntimeContext').mockResolvedValue({ runtimeBindingId: 'binding-a' });
    vi.spyOn(internals, 'configForRuntime').mockReturnValue({});
    vi.spyOn(internals, 'runtimeConfigForRuntime').mockReturnValue({
      chatArchivePolicy: vi.fn(async () => ({ enabled: true }))
    });
    vi.spyOn(internals, 'chatArchiveForRuntime').mockReturnValue({ listChats });
    vi.spyOn(internals, 'archiveHistoryCandidatesForRuntime').mockResolvedValue([]);

    const result = await operations.chatArchiveBrowse({ runtimeBindingId: 'binding-a' });

    expect(result).toMatchObject({
      chats: [{ chatId: 'group@g.us', chatDisplayName: 'Launch Group' }],
      historyCandidates: [],
      results: []
    });
    expect(result).not.toHaveProperty('diagnostics');
    expect(listChats).toHaveBeenCalledOnce();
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const hostHeaders = { host: 'wabp.topomare.de' };
    const html = await server.inject({ method: 'GET', url: '/', headers: hostHeaders });
    const jsAsset = html.body.match(/src="([^"]+\.js)"/)?.[1];
    const cssAsset = html.body.match(/href="([^"]+\.css)"/)?.[1];
    expect(jsAsset).toBeTruthy();
    expect(cssAsset).toBeTruthy();
    const [js, css, routeFallback] = await Promise.all([
      server.inject({ method: 'GET', url: jsAsset ?? '/missing.js', headers: hostHeaders }),
      server.inject({ method: 'GET', url: cssAsset ?? '/missing.css', headers: hostHeaders }),
      server.inject({ method: 'GET', url: '/bot/plugins/wabs', headers: hostHeaders })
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

  it('renders account-owned WhatsApp linking and readiness controls', () => {
    const app = whatsAppAccountsPageSource();
    const css = operatorClientStyles();

    expect(app).toContain('WhatsAppAccountsProvidersPage');
    expect(app).toContain('useOptionalPageData<LauncherState>(settingsPage?.apiPath');
    expect(app).toContain('/api/v1/whatsapp-sessions/link');
    expect(app).toContain('/pairing-code');
    expect(app).toContain("method: 'DELETE'");
    expect(app).toContain('Connect account');
    expect(app).toContain('function AccountDetail');
    expect(app).toContain('aria-label="WhatsApp accounts"');
    expect(app).toContain('whatsAppAccountGroups');
    expect(app).toContain('visibleWhatsAppAccount');
    expect(app).toContain('selectActiveLinkSession');
    expect(app).toContain('sessionIsActiveLinkState');
    expect(app).toContain('selectAccountRuntime');
    expect(app).toContain('accountReadiness');
    expect(app).toContain('accountHasPriorLinkedIdentity');
    expect(app).toContain('WhatsApp is not ready for this account.');
    expect(app).toContain('The primary device is linked.');
    expect(app).toContain('Link the primary device again');
    // One WhatsApp connection per account: no extra connections, no provider choice, no Baileys.
    expect(app).not.toContain('AdditionalProvidersPanel');
    expect(app).not.toContain('Extra connections');
    expect(app).not.toMatch(/baileys/i);
    expect(app).not.toContain('primaryProviderId');
    expect(app).not.toContain('Connection method');
    expect(app).not.toMatch(/secondary provider|feature provider|main connection/i);
    expect(app).not.toContain('transportProviders');
    expect(app).not.toContain('SecondaryProvidersPanel');
    expect(app).not.toContain('Secondary Providers');
    expect(app).not.toContain('providerTypeLabel');
    expect(app).not.toContain("'Browser'");
    expect(app).not.toContain("'Socket'");
    expect(app).not.toContain('/api/v1/whatsapp-accounts\', {');
    expect(app).not.toContain('Create runtime');
    expect(app).not.toContain('/api/v1/runtimes/templates');
    expect(app).toContain('account-settings-workspace');
    expect(app).not.toContain('SplitWorkspace');
    expect(app).toContain('DetailHeader');
    expect(app).toContain('function SessionWorkspace');
    expect(app).not.toContain('function WhatsAppAccountDrawer');
    expect(app).not.toContain('function AccountDrawer');
    expect(app).not.toContain('Bot Container');
    expect(app).not.toContain('SelectedRuntimeLinkPanel');
    expect(app).not.toContain('Primary transport degraded');
    expect(app).not.toContain('Transport mode');
    expect(app).not.toContain('PrimaryWhatsAppLinkPanel');
    expect(app).toContain('export function WhatsAppConnectionPanel');
    expect(app).not.toContain('WebFeatureProviderPanel');
    expect(app).not.toContain('${providerLabel} Feature Provider');
    expect(app).toContain('PairingCodeRequestForm');
    expect(app).toContain('/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code');
    expect(app).toContain('const result = await api<WhatsAppSessionLinkState>');
    expect(app).toContain('waitForResult: false');
    expect(app).toContain('loading={requesting || Boolean(props.pending)}');
    expect(app).toContain('Pairing code request accepted. The code will appear here automatically.');
    expect(app).toContain('Pairing code received.');
    expect(app).not.toContain('pairing code requested.');
    expect(app).toContain('The pairing code could not be requested');
    expect(app).toContain('/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/providers/${CONNECTION_PROVIDER_ID}');
    expect(app).toContain("const CONNECTION_PROVIDER_ID = 'whatsmeow';");
    expect(app).not.toContain('Runtime QR Code');
    expect(app).not.toContain('providerSupportsPairingCode');
    expect(app).not.toContain('PairingCodeRequestPanel');
    expect(app).not.toContain("label: 'Bot Settings'");
    expect(app).toContain('Start bot');
    expect(app).toContain('Restart bot');
    expect(app).toContain('/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/${action}');
    expect(app).toContain('onRuntimeRecovery');
    expect(app).toContain('Linking is in progress.');
    expect(app).toContain('!connectionConfirmedLinked');
    expect(app).not.toContain('!accountWhatsappReady(props.account)');
    expect(app).not.toContain('WhatsApp Link');
    expect(app).not.toContain('Bot name');
    expect(app).toContain('ActiveLinkingPanel');
    expect(app).not.toContain('ProviderLinkCredentialPanel');
    expect(app).not.toContain('providerLinkRows');
    expect(app).not.toContain('primaryProviderIdForAccount');
    expect(app).toContain('connectionForSession');
    expect(app).toContain('accountWhatsappReady');
    expect(app).toContain('hasPriorLink');
    expect(app).not.toContain('runtimeConnection.data?.runtimeStatus?.transport');
    expect(app).not.toContain('live runtime provider is connected');
    expect(app).not.toContain("status: savedAuthIdle ? 'on_demand'");
    expect(app).not.toContain("provider.role === 'feature' && runtimeProvider.state === 'idle' && hasSavedAuth");
    expect(app).not.toContain("return 'on demand';");
    expect(app).not.toContain("`secondary (${provider.kind})`");
    expect(app).not.toContain("'ready (on demand)'");
    expect(app).not.toContain('linkProviders={providers}');
    expect(app).not.toContain("const linkedOnDemand = component.state === 'idle' && Boolean(props.linkProvider?.linked);");
    expect(app).not.toContain("component.connected ? 'connected' : linkedOnDemand ? 'linked' : 'not linked'");
    expect(app).toContain('Cancel linking');
    expect(app).not.toContain('Set up');
    expect(app).toContain('Stop ${botText} for ${action}?');
    expect(app).not.toContain('Stop bot and ${action}?');
    expect(app).toContain('stopRunningRuntime: true');
    expect(app).toContain('Linking stopped before it finished.');
    expect(app).toContain('Linked and connected to WhatsApp.');
    expect(app).not.toContain('Provider rows below show');
    expect(app).not.toContain('saved auth only');
    expect(app).toContain('props.account.runningRuntimes > 0 ? 5000 : null');
    expect(app).not.toContain('/providers/${providerId}');
    expect(app).not.toContain('No WhatsApp WID is bound, so deletion happens immediately.');
    expect(app).not.toContain('Provider Routing');
    expect(app).toContain('title="WhatsApp connection"');
    expect(app).not.toContain('Primary device link');
    expect(app).toContain('<DeviceLinkButton');
    expect(app).toContain('Link by hand (QR code or pairing code)');
    expect(app).toContain('Waiting for WhatsApp to send a QR code');
    expect(css.replace(/\r\n/g, '\n')).toContain('.whatsapp-web-overlay-launcher {\n    display: none;');
    expect(app).not.toContain("data.account.wid ?? 'Unlinked'");
    expect(app).toContain('Get pairing code');
    expect(app).not.toContain('Forget account');
    expect(app).not.toContain('Stop bots and forget account');
    expect(app).not.toContain('Forgetting this account will unlink WhatsApp first');
    expect(app).not.toContain('stopRunningRuntime: runtimeRunning');
    expect(app).not.toContain("setSessionWorkspaceTab('overview')");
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

  it('defaults accounts to manual operator-console boot start', () => {
    const settings = loadAccountRuntimeSettings({}, path.join(makeTempDir(), '.env.missing'));
    const input = normalizeCreateAccountRuntimeInput({
      whatsAppSessionId: 'account-a',
      whatsAppAccountId: 'bot-a',
      appPort: 3210,
      settings: {}
    });
    const explicit = normalizeCreateAccountRuntimeInput({
      whatsAppAccountId: 'bot-b',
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
    const app = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/access/AccessPage.tsx'), 'utf8');
    const actions = readFileSync(path.resolve('src/platform/operatorConsole/actionDefinitions.ts'), 'utf8');

    expect(app).toContain('AccessPage');
    expect(app).toContain("useOptionalPageData<JsonRecord>");
    expect(app).not.toContain('Roles in shared settings');
    expect(app).toContain('Exceptions');
    expect(app).toContain('Check access');
    expect(app).toContain('What can they do?');
    expect(app).toContain('readableDisplayNameForRecord(account)');
    expect(app).not.toContain('Raw Inventory');
    expect(app).not.toContain('<ActionRunner actions={props.actions}');
    expect(actions).toContain("id: 'subowner.list'");
    expect(actions).toContain("id: 'subowner.grant'");
    expect(actions).toContain("id: 'subowner.revoke'");
    expect(actions).not.toContain("id: 'account.setKnownType'");
    expect(actions).not.toContain("id: 'account.setAccessPlane'");
    expect(actions).not.toContain("id: 'account.setScopedRole'");
    expect(actions).not.toContain("id: 'owner.accept'");
  });

  it('serves structured known accounts and rejects the retired role overwrite', async () => {
    const accountList = vi.spyOn(AccountManager.prototype, 'listKnownAccountInventory').mockResolvedValue({
      knownTypes: ['bot_admin', 'bot_group', 'bot_contact'],
      accessPlanes: ['none', 'bot_admin', 'group_admin', 'group_member'],
      roles: ['member', 'scope_admin'],
      groupParticipantSync: [],
      rows: [{
        identityId: 'identity-1',
        displayName: 'Bruno Lopes',
        wid: '351900000001@c.us',
        lid: '100000000000001@lid',
        knownType: 'bot_group',
        accessPlane: 'group_member',
        accessPlanes: ['group_member'],
        scopesAndRoles: [{
          scopeId: 'scope-1',
          scopeName: 'Grupo de ensaio',
          groupId: 'group-1',
          groupWid: '120363425818396328@g.us',
          groupDisplayName: 'Grupo de ensaio',
          roleName: 'member'
        }],
        botContact: true
      }]
    });
    const listAssignments = vi.spyOn(PermissionManager.prototype, 'listAssignments').mockResolvedValue([{
      id: 'assignment-1',
      principalWid: '351900000001@c.us',
      principalDisplayName: 'Bruno Lopes',
      roleName: 'member',
      scopeId: 'scope-1',
      scopeName: 'Grupo de ensaio',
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
    const operations = new OperatorConsoleOperationsService(db as never, {} as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses()
    });

    await expect(operations.executeOperatorConsoleAction('account.list', { runtimeBindingId: 'docker-local' })).resolves.toMatchObject({
      ok: true,
      result: {
        rows: [{
          displayName: 'Bruno Lopes',
          wid: '351900000001@c.us',
          lid: '100000000000001@lid'
        }]
      }
    });
    await expect(operations.executeOperatorConsoleAction('account.setScopedRole', {
      wid: '351900000001@c.us', scopeId: 'scope-1', roleName: 'scope_admin', runtimeBindingId: 'docker-local', confirm: true
    })).rejects.toThrow();
    expect(accountList).toHaveBeenCalledOnce();
    expect(listAssignments).not.toHaveBeenCalled();
    expect(revokeRole).not.toHaveBeenCalled();
    expect(grantRole).not.toHaveBeenCalled();
  });

  it('grants and revokes selected subowners without legacy owner action paths', async () => {
    const getOwnerIdentityId = vi.spyOn(OwnerManager.prototype, 'getOwnerIdentityId').mockResolvedValue('identity-owner');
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
    const operations = new OperatorConsoleOperationsService(db as never, {} as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses()
    });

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

    expect(getOwnerIdentityId).toHaveBeenCalledTimes(2);
    expect(grantSubowner).toHaveBeenNthCalledWith(1, 'identity-owner', 'a@c.us');
    expect(grantSubowner).toHaveBeenNthCalledWith(2, 'identity-owner', 'b@c.us');
    expect(revokeSubowner).toHaveBeenNthCalledWith(1, 'identity-owner', 'c@c.us');
    expect(revokeSubowner).toHaveBeenNthCalledWith(2, 'identity-owner', 'd@c.us');
  });



  it('restores runtime env files with live shared runtime infra instead of example placeholders', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env.docker.example'), [
      'DATABASE_URL=postgresql://wa_bot:wa_bot@wabp-whatsapp-bot-platform-postgres:5432/wa_bot?schema=public',
      'REDIS_URL=redis://wabp-whatsapp-bot-platform-redis:6379',
      'PIWIGO_WABP_NETWORK=wabp-integration',
      'WABP_BOT_NETWORK_ALIAS=wabp-whatsapp-bot-platform-bot',
      'WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres',
      'WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis',
      'PIWIGO_WABP_CONFIG_DIR=/absolute/path/to/piwigo/local/config',
      'PIWIGO_WABP_CONFIG_GID=1001',
      'BOT_INTERNAL_ADMIN_TOKEN_FILE=/run/piwigo-wabp/wabp-bot-admin-token.txt'
    ].join('\n'), 'utf8');
    vi.stubEnv('DATABASE_URL', 'postgresql://custom_user:custom_pass@postgres:5432/custom_db?schema=public');
    vi.stubEnv('REDIS_URL', 'redis://redis:6379/2');
    vi.stubEnv('PIWIGO_WABP_NETWORK', 'wabp-integration');
    vi.stubEnv('WABP_BOT_NETWORK_ALIAS', 'wabp-live-bot');
    vi.stubEnv('WABP_POSTGRES_NETWORK_ALIAS', 'wabp-live-postgres');
    vi.stubEnv('WABP_REDIS_NETWORK_ALIAS', 'wabp-live-redis');
    vi.stubEnv('PIWIGO_WABP_CONFIG_DIR', '/srv/piwigo/piwigo-data/piwigo/local/config');
    vi.stubEnv('PIWIGO_WABP_CONFIG_GID', '1001');

    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const db = {
      runtimeBinding: {
        findMany: vi.fn(async () => [{
          id: 'binding-a',
          envFile: '.env.bot-a',
          whatsAppAccountId: 'profile-a',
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
      runtimeBindingConfig: {
        findUnique: vi.fn(async () => null)
      }
    };
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, { db: db as never });

    await expect(accountRuntimes.restoreMissingRuntimeBindingEnvFiles()).resolves.toBe(1);

    const envText = readFileSync(path.join(repoRoot, '.env.bot-a'), 'utf8');
    expect(envText).toContain('PIWIGO_WABP_CONFIG_DIR=/srv/piwigo/piwigo-data/piwigo/local/config');
    expect(envText).toContain('PIWIGO_WABP_CONFIG_GID=1001');
    expect(envText).not.toContain('/absolute/path/to/piwigo/local/config');
    expect(envText).toContain('@wabp-live-postgres:5432/custom_db');
    expect(envText).toContain('REDIS_URL=redis://wabp-live-redis:6379/2');
    expect(envText).toContain('WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot');
    expect(envText).toContain('WABP_POSTGRES_NETWORK_ALIAS=wabp-live-postgres');
    expect(envText).toContain('WABP_REDIS_NETWORK_ALIAS=wabp-live-redis');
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
  });

  it('reports a migrated database when every required table is present', async () => {
    const operations = new OperatorConsoleOperationsService(
      migratedLanguageDb() as never,
      {} as never
    );

    await expect(operations.databaseStatus()).resolves.toEqual({
      ok: true,
      connected: true,
      migrated: true
    });
  });

  it('requires explicit authoritative WhatsApp absence before completing durable dismantles', () => {
    expect(durableDismantleResultComplete({ left: true })).toBe(false);
    expect(durableDismantleResultComplete({
      left: true,
      whatsAppAbsenceVerified: true
    })).toBe(true);
    expect(durableDismantleResultComplete({
      communityDeactivated: true,
      whatsAppAbsenceVerified: true,
      childResults: [{ whatsAppAbsenceVerified: false }]
    })).toBe(false);
    expect(durableDismantleResultComplete({
      communityDeactivated: true,
      whatsAppAbsenceVerified: true,
      childResults: [{ whatsAppAbsenceVerified: true }]
    })).toBe(true);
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
        whatsAppAccountId: 'docker-local',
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
    const operations = new OperatorConsoleOperationsService(db as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }), repoRoot);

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

  it('serves scoped calendar subscriptions and publishes through the selected runtime', async () => {
    const repoRoot = makeTempDir();
    await migratePluginDatabases({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
    });
    const calendarPath = path.join(repoRoot, 'account-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics');
    mkdirSync(path.dirname(calendarPath), { recursive: true });
    writeFileSync(calendarPath, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', 'utf8');
    const fetchMock = vi.fn(async (url: URL, _init?: RequestInit) => {
      if (url.pathname === '/internal/runtime/status') {
        return new Response(JSON.stringify(runtimeBridgeStatusFixture('session-1', 'runtime-1', 'account-1')));
      }
      const publication = {
        enabled: true, attempted: true, ok: true, generation: 1,
        endpointUrl: 'workspace-connector', feedId: 'events', label: 'Events Feed',
        updatedAt: '2026-07-12T12:00:00.000Z'
      };
      const registry = createPluginDatabaseRegistry({
        rootDir: repoRoot, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID,
        declarations: eventsDatabases
      });
      try {
        recordCalendarPublicationStatus(eventsDatabase(registry), {
          scopeId: 'scope-1', calendarId: 'events', generation: 1,
          generatedAt: publication.updatedAt, generatedEventCount: 0, publication
        });
      } finally {
        registry.closeAll();
      }
      return new Response(JSON.stringify({ ok: true, result: publication }));
    });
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
    installEventsConsoleFixture(manager);
    const db = {
      botProfile: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
      runtimeBinding: {
        findUnique: vi.fn(async () => ({
          id: 'runtime-1',
          whatsAppSessionId: 'session-1',
          whatsAppAccountId: 'account-1',
          envFile: '.env.selected-calendar-runtime'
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
        WHATSAPP_ACCOUNT_ID: 'operator-console',
        PLUGIN_DATABASE_DIR: repoRoot,
        piwigoCalendarPublicationSecret: 'secret'
      }),
      repoRoot,
      {
        publicOrigin: 'https://console.example.test',
        identityAddresses: operatorConsoleIdentityAddresses(),
        runtimeBridgeTarget: () => ({
          whatsAppSessionId: 'session-1', runtimeBindingId: 'runtime-1', whatsAppAccountId: 'account-1',
          appBaseUrl: 'http://calendar-runtime:3000', token: 'calendar-bridge-token'
        })
      }
    );

    await expect(pluginCall(operations, 'official.community-events', 'eventsCalendarSubscriptionInfo', { scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' })).resolves.toMatchObject({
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
    await expect(operations.pluginCalendarSubscriptionDocument('official.community-events', { scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'calendar-token' }))
      .resolves.toMatchObject({ mimeType: 'text/calendar; charset=utf-8', body: expect.stringContaining('BEGIN:VCALENDAR') });
    await expect(operations.pluginCalendarSubscriptionDocument('official.community-events', { scopeId: 'scope-empty', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'calendar-token' }))
      .resolves.toMatchObject({ mimeType: 'text/calendar; charset=utf-8', body: expect.stringContaining('BEGIN:VCALENDAR') });
    expect(existsSync(path.join(
      repoRoot,
      'account-1',
      'official.community-events',
      'calendar-exports',
      'calendar',
      'scope-empty',
      'events.ics'
    ))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(operations.pluginCalendarSubscriptionDocument('official.community-events', { scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }, { token: 'wrong' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(pluginCall(operations, 'official.community-events', 'rotateEventsCalendarSubscriptionToken', { scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }))
      .resolves.toMatchObject({ tokenConfigured: true, url: expect.stringContaining('token=') });
    await expect(pluginCall(operations, 'official.community-events', 'publishEventsCalendar', { scopeId: 'scope-1', calendarId: 'events', runtimeBindingId: 'runtime-1' }))
      .resolves.toMatchObject({
        publication: {
          enabled: true,
          configured: true,
          endpointUrl: 'workspace-connector',
          feedId: 'events',
          label: 'Events Feed',
          updatedAt: '2026-07-12T12:00:00.000Z'
        }
      });
    expect(fetchMock).toHaveBeenLastCalledWith(
      new URL('http://calendar-runtime:3000/internal/admin/actions/official.community-events.publishCalendar'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-wa-bot-admin-token': 'calendar-bridge-token' }),
        body: JSON.stringify({ scopeId: 'scope-1', calendarId: 'events' })
      })
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(PluginStoreService.prototype.consolePlugin).toHaveBeenCalledWith(EVENTS_PLUGIN_ID, expect.objectContaining({
      runtimeBindingId: 'runtime-1',
      whatsAppAccountId: 'account-1'
    }));
    expect(manager.configure).toHaveBeenCalledWith('official.community-events', 'scope-1', expect.objectContaining({
      calendars: [expect.objectContaining({
        id: 'events',
        subscriptionToken: expect.any(String)
      })]
    }));
  });

  it('fails closed without overwriting a calendar when its authoritative event schema is unavailable', async () => {
    const repoRoot = makeTempDir();
    const calendarPath = path.join(
      repoRoot,
      'account-1',
      'official.community-events',
      'calendar-exports',
      'calendar',
      'scope-1',
      'events.ics'
    );
    mkdirSync(path.dirname(calendarPath), { recursive: true });
    writeFileSync(calendarPath, 'SENTINEL-CALENDAR', 'utf8');
    const databaseOptions = {
      rootDir: repoRoot, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    };
    const writer = createPluginDatabaseRegistry(databaseOptions);
    eventsDatabase(writer).exec('PRAGMA user_version = 0;');
    writer.closeAll();
    const operations = new EventsConsoleOperations({
      openDatabases: () => createPluginDatabaseRegistry({ ...databaseOptions, readOnly: true })
    } as never);
    const refresh = operations as unknown as {
      renderEventsCalendarDocumentState(
        context: {
          runtimeBindingId: string;
          whatsAppSessionId: string;
          whatsAppAccountId: string;
        },
        config: ReturnType<typeof parseEventsConfig>,
        scopeId: string,
        calendarId: string
      ): Promise<unknown>;
    };

    await expect(refresh.renderEventsCalendarDocumentState(
      {
        runtimeBindingId: 'runtime-1',
        whatsAppSessionId: 'session-1',
        whatsAppAccountId: 'account-1'
      },
      parseEventsConfig({ enabled: true, timezone: 'UTC' }),
      'scope-1',
      'events'
    )).rejects.toThrow(/no such table/i);
    expect(readFileSync(calendarPath, 'utf8')).toBe('SENTINEL-CALENDAR');
  });

  it('assigns unresolved event calendar ownership idempotently and rejects conflicting reassignment', async () => {
    const { operations, repoRoot } = await legacyOperatorCalendarOwnershipHarness([
      'evt-calendar-assignment'
    ]);

    await expect(pluginCall(operations, 'official.community-events', 'assignOfficialEventCalendarOwnership', {
      scopeId: 'scope-1',
      eventId: 'evt-calendar-assignment',
      runtimeBindingId: 'runtime-1',
      calendarId: 'events',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      eventId: 'evt-calendar-assignment',
      calendarId: 'events',
      changed: true,
      unresolvedCount: 0,
      publications: [expect.objectContaining({ calendarId: 'events' })]
    });
    expect(readOperatorCalendarOwnershipEvent(repoRoot, 'evt-calendar-assignment')).toMatchObject({
      calendarId: 'events',
      calendarOwnershipStatus: 'assigned'
    });

    await expect(pluginCall(operations, 'official.community-events', 'assignOfficialEventCalendarOwnership', {
      scopeId: 'scope-1',
      eventId: 'evt-calendar-assignment',
      runtimeBindingId: 'runtime-1',
      calendarId: 'events',
      confirm: true
    })).resolves.toMatchObject({
      changed: false,
      unresolvedCount: 0
    });

    await expect(pluginCall(operations, 'official.community-events', 'assignOfficialEventCalendarOwnership', {
      scopeId: 'scope-1',
      eventId: 'evt-calendar-assignment',
      runtimeBindingId: 'runtime-1',
      calendarId: null,
      confirm: true
    })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Event calendar ownership is already resolved and immutable.'
    });
  });

  it('supports intentional no-calendar ownership and blocks publication until every legacy event is resolved', async () => {
    const { operations, repoRoot } = await legacyOperatorCalendarOwnershipHarness([
      'evt-calendar-none',
      'evt-calendar-pending'
    ]);

    await expect(pluginCall(operations, 'official.community-events', 'publishEventsCalendar', {
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    })).rejects.toThrow(
      'Calendar publication for scope scope-1 is blocked until authoritative ownership is assigned'
    );

    await expect(pluginCall(operations, 'official.community-events', 'assignOfficialEventCalendarOwnership', {
      scopeId: 'scope-1',
      eventId: 'evt-calendar-none',
      runtimeBindingId: 'runtime-1',
      calendarId: null,
      confirm: true
    })).resolves.toMatchObject({
      changed: true,
      calendarId: null,
      unresolvedCount: 1,
      publications: []
    });
    expect(readOperatorCalendarOwnershipEvent(repoRoot, 'evt-calendar-none')).toMatchObject({
      calendarId: null,
      calendarOwnershipStatus: 'none'
    });

    await expect(pluginCall(operations, 'official.community-events', 'publishEventsCalendar', {
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    })).rejects.toThrow('evt-calendar-pending');

    await expect(pluginCall(operations, 'official.community-events', 'assignOfficialEventCalendarOwnership', {
      scopeId: 'scope-1',
      eventId: 'evt-calendar-pending',
      runtimeBindingId: 'runtime-1',
      calendarId: 'events',
      confirm: true
    })).resolves.toMatchObject({
      changed: true,
      unresolvedCount: 0,
      publications: [expect.objectContaining({ calendarId: 'events' })]
    });
    await expect(pluginCall(operations, 'official.community-events', 'eventsCalendarSubscriptionInfo', {
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    })).resolves.toMatchObject({
      calendarId: 'events',
      exportStatus: { generatedEventCount: 1 }
    });

    const feed = readFileSync(path.join(
      repoRoot,
      'account-1',
      'official.community-events',
      'calendar-exports',
      'calendar',
      'scope-1',
      'events.ics'
    ), 'utf8');
    expect(feed).toContain('evt-calendar-pending@official.community-events.whatsapp-bot-platform');
    expect(feed).not.toContain('evt-calendar-none@official.community-events.whatsapp-bot-platform');
  });

  it('marks only exact active adopted child groups as lifecycle completion options', async () => {
    const repoRoot = makeTempDir();
    await migratePluginDatabases({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
    });
    const eventRegistry = createPluginDatabaseRegistry({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      insertEvent(eventsDatabase(eventRegistry), operatorCalendarEventFixture({
        id: 'evt-incomplete-adoption',
        origin: 'adopted_group',
        groupLifecycleStatus: 'poll_closed',
        pollWaMsgId: undefined,
        subgroupChatId: 'event-group@g.us'
      }));
      insertEvent(eventsDatabase(eventRegistry), operatorCalendarEventFixture({
        id: 'evt-other-profile',
        profileId: 'walking',
        origin: 'adopted_group',
        groupLifecycleStatus: 'poll_closed',
        pollWaMsgId: undefined,
        subgroupChatId: 'event-group@g.us'
      }));
      insertEvent(eventsDatabase(eventRegistry), operatorCalendarEventFixture({
        id: 'evt-completed',
        origin: 'adopted_group',
        eventStatus: 'completed',
        groupLifecycleStatus: 'cleaned',
        pollWaMsgId: undefined,
        subgroupChatId: 'normal-group@g.us'
      }));
    } finally {
      eventRegistry.closeAll();
    }

    const defaultEventsConfig = parseEventsConfig({ enabled: true, timezone: 'UTC' });
    const manager = {
      resolveConfig: vi.fn(async () => ({
        config: {
          ...defaultEventsConfig,
          eventProfiles: defaultEventsConfig.eventProfiles.map((profile) => profile.id === 'climbing'
            ? { ...profile, announcementGroupWid: 'announce@g.us' }
            : profile)
        }
      }))
    };
    installEventsConsoleFixture(manager);
    const db = {
      ...runtimeBindingDb({
        runtimeBindingId: 'runtime-1',
        whatsAppSessionId: 'session-1',
        whatsAppAccountId: 'account-1',
        envFile: null
      }),
      botProfile: {
        findFirst: vi.fn(async () => ({ id: 'scope-1' }))
      },
      unit: { findMany: vi.fn(async () => [{ rootChatId: 'community@g.us', name: 'Community' }]) },
      unitChat: { findMany: vi.fn(async () => [{ unitId: 'community-unit', chatId: 'community@g.us' }]) },
      groupRegistry: {
        findFirst: vi.fn(async () => ({ chatId: 'community@g.us', displayName: 'Topo & Maré' })),
        findUnique: vi.fn(async () => ({ chatId: 'announce@g.us', displayName: 'Announcements' })),
        findMany: vi.fn(async ({ where }: { where: { chatProfiles?: unknown } }) => where.chatProfiles ?
          [{ chatId: 'community@g.us', displayName: 'Community', chatProfiles: [{ botProfileId: 'scope-1' }], communityMetadata: { isCommunity: true } }] : [
          {
            chatId: 'event-group@g.us',
            displayName: 'Friday event',
            communityMetadata: { isCommunityAnnounce: false }
          },
          {
            chatId: 'normal-group@g.us',
            displayName: 'Available child group',
            communityMetadata: { isCommunityAnnounce: false }
          }
        ])
      },
      waMessageSearchDocument: {
        findMany: vi.fn(async () => [])
      }
    };
    const operations = new OperatorConsoleOperationsService(
      db as never,
      appConfig({
        WHATSAPP_ACCOUNT_ID: 'operator-console',
        PLUGIN_DATABASE_DIR: repoRoot
      }),
      repoRoot,
      { identityAddresses: operatorConsoleIdentityAddresses() }
    );

    await expect(pluginCall(operations, 'official.community-events', 'officialEventsAdoptionOptions', {
      scopeId: 'scope-1',
      profileId: 'climbing',
      runtimeBindingId: 'runtime-1'
    })).resolves.toMatchObject({
      groupOptions: [
        {
          value: 'event-group@g.us',
          label: 'Friday event',
          eventId: 'evt-incomplete-adoption'
        },
        {
          value: 'normal-group@g.us',
          label: 'Available child group'
        }
      ]
    });
  });

  it('reports Poll Assistant attendance snapshots in Community Events vote counts', async () => {
    const repoRoot = makeTempDir();
    await migratePluginDatabases({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
    });
    const event = operatorCalendarEventFixture({
      id: 'evt-poll-assistant-summary',
      groupLifecycleStatus: 'poll_closed',
      pollGeneration: 1,
      closedAt: '2026-07-11T00:31:00.000Z',
      pollOptions: [
        { id: 'going', label: 'Going', responseClassId: 'attending' },
        { id: 'ride', label: 'Needs a ride', responseClassId: 'not_attending' }
      ],
      responseClasses: [
        { id: 'attending', label: 'Attending', includeInEventGroup: true, includeInAttendanceCount: true },
        { id: 'not_attending', label: 'Not attending', includeInEventGroup: false, includeInAttendanceCount: false }
      ]
    });
    const request = eventAttendanceLifecycleRequest({
      eventId: event.id,
      generation: 1,
      groupWid: event.groupWid!,
      question: event.pollQuestion!,
      options: event.pollOptions,
      allowMultipleAnswers: false,
      closeAt: event.closeAt
    });
    const snapshot: PollAssistantLifecycleSnapshot = {
      schemaVersion: 1,
      sourcePluginId: EVENTS_PLUGIN_ID,
      sourceIdempotencyKey: request.sourceIdempotencyKey,
      groupWid: event.groupWid!,
      pollId: request.definition.id,
      roundId: 'round-poll-assistant-summary',
      pollWaMessageId: event.pollWaMsgId!,
      cutoffAt: event.closeAt,
      finalizedAt: '2026-07-11T00:31:00.000Z',
      ballots: [
        {
          voterIdentityId: 'identity-one',
          voterWid: 'one@c.us',
          selectedOptionIds: ['going'],
          sourceWaMessageId: 'vote-one',
          interactedAt: '2026-07-10T20:00:00.000Z',
          receivedAt: '2026-07-10T20:00:01.000Z'
        },
        {
          voterIdentityId: 'identity-two',
          voterWid: 'two@c.us',
          selectedOptionIds: ['ride'],
          sourceWaMessageId: 'vote-two',
          interactedAt: '2026-07-10T20:01:00.000Z',
          receivedAt: '2026-07-10T20:01:01.000Z'
        }
      ]
    };
    const registry = createPluginDatabaseRegistry({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      insertEvent(eventsDatabase(registry), {
        ...event,
        attendanceLifecycle: {
          owner: 'poll_assistant',
          generation: 1,
          sourceIdempotencyKey: request.sourceIdempotencyKey,
          request,
          pollId: snapshot.pollId,
          roundId: snapshot.roundId,
          snapshotSha256: eventAttendanceSnapshotSha256(snapshot),
          snapshot,
          finalizedAt: snapshot.finalizedAt
        }
      });
    } finally {
      registry.closeAll();
    }

    const eventsConfig = parseEventsConfig({ enabled: true, timezone: 'UTC' });
    installEventsConsoleFixture({
      resolveConfig: vi.fn(async () => ({ config: eventsConfig }))
    });
    const operations = new OperatorConsoleOperationsService({
      ...runtimeBindingDb({
        runtimeBindingId: 'runtime-1',
        whatsAppSessionId: 'session-1',
        whatsAppAccountId: 'account-1',
        envFile: null
      }),
      botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) }
    } as never, appConfig({
      WHATSAPP_ACCOUNT_ID: 'operator-console',
      PLUGIN_DATABASE_DIR: repoRoot
    }), repoRoot, { identityAddresses: operatorConsoleIdentityAddresses() });

    await expect(pluginCall(operations, 'official.community-events', 'officialEventsForScope', {
      scopeId: 'scope-1',
      runtimeBindingId: 'runtime-1'
    })).resolves.toMatchObject({
      events: [{
        id: event.id,
        groupLifecycleStatus: 'poll_closed',
        voteCount: 2,
        attendanceCount: 1
      }]
    });
  });

  it('updates cancelled official event calendar disposition and regenerates the feed', async () => {
    const repoRoot = makeTempDir();
    await migratePluginDatabases({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases,
      packageDir: path.join(process.cwd(), '.cache/official-plugin-tests/community-events/src')
    });
    const eventRegistry = createPluginDatabaseRegistry({
      rootDir: repoRoot,
      whatsAppAccountId: 'account-1',
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      insertEvent(eventsDatabase(eventRegistry), operatorCalendarEventFixture({
        eventStatus: 'cancelled',
        calendarStatus: 'cancelled',
        cancelledAt: '2026-07-02T00:00:00.000Z',
        cancelledByWid: `topomare-${TEST_CONSOLE_OWNER_USER_ID}@system`,
        cancelledByLabel: 'Operator Console'
      }));
    } finally {
      eventRegistry.closeAll();
    }
    const eventsConfig = parseEventsConfig({ enabled: true, timezone: 'UTC' });
    const manager = {
      resolveConfig: vi.fn(async () => ({ config: eventsConfig }))
    };
    installEventsConsoleFixture(manager);
    const db = {
      botProfile: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
      runtimeBinding: {
        findUnique: vi.fn(async () => ({
          id: 'runtime-1',
          whatsAppSessionId: 'session-1',
          whatsAppAccountId: 'account-1',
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
        WHATSAPP_ACCOUNT_ID: 'operator-console',
        PLUGIN_DATABASE_DIR: repoRoot
      }),
      repoRoot,
      { identityAddresses: operatorConsoleIdentityAddresses() }
    );

    simulateCalendarRuntime(operations, repoRoot, eventsConfig);
    await expect(pluginCall(operations, 'official.community-events', 'setOfficialEventCalendarDisposition', {
      scopeId: 'scope-1',
      eventId: 'evt-console-calendar',
      runtimeBindingId: 'runtime-1',
      calendarDisposition: 'hidden',
      reason: 'operator removed cancelled event from calendar'
    })).resolves.toMatchObject({
      eventId: 'evt-console-calendar',
      calendarDisposition: 'hidden',
      changed: true
    });
    const hiddenFeed = readFileSync(path.join(repoRoot, 'account-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics'), 'utf8');
    expect(hiddenFeed).toContain('BEGIN:VCALENDAR');
    expect(hiddenFeed).not.toContain('SUMMARY:Late calendar pull');

    await expect(pluginCall(operations, 'official.community-events', 'setOfficialEventCalendarDisposition', {
      scopeId: 'scope-1',
      eventId: 'evt-console-calendar',
      runtimeBindingId: 'runtime-1',
      calendarDisposition: 'cancelled'
    })).resolves.toMatchObject({
      eventId: 'evt-console-calendar',
      calendarDisposition: 'cancelled',
      changed: true
    });
    const cancelledFeed = readFileSync(path.join(repoRoot, 'account-1', 'official.community-events', 'calendar-exports', 'calendar', 'scope-1', 'events.ics'), 'utf8');
    expect(cancelledFeed).toContain('STATUS:CANCELLED');
    expect(cancelledFeed).toContain('SUMMARY:Bouldering in Sintra');
  });

  it('passes selected runtime context to official events operations on the shared plugin route, with the payloads the old routes built', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const handlers = {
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
          subscriptionUrl: 'https://receiver.example/feed.php?token=feed-token',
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
        groupOptions: [{ value: 'event-group@g.us', label: 'Bouldering Crew', chatId: 'event-group@g.us', eventId: 'evt-incomplete-adoption' }],
        warnings: []
      })),
      terminateOfficialEvent: vi.fn(async () => ({
        scopeId: 'scope-1',
        eventId: 'evt-1',
        runtimeBindingId: 'runtime-1',
        status: 'cancelled',
        cancelledAt: '2026-07-12T12:00:00.000Z'
      })),
      retryOfficialEventCancellationCleanup: vi.fn(async () => ({
        scopeId: 'scope-1',
        eventId: 'evt-1',
        runtimeBindingId: 'runtime-1',
        status: 'queued',
        rearmedArtifacts: 2
      })),
      replayOfficialEventCalendarHint: vi.fn(async () => ({
        ok: true,
        scopeId: 'scope-1',
        eventId: 'evt-1',
        runtimeBindingId: 'runtime-1',
        status: 'already_sent',
        trigger: 'poll_published',
        deliveryKey: 'initial',
        profileId: 'climbing',
        announcementGroupWid: 'announce@g.us'
      })),
      setOfficialEventCalendarDisposition: vi.fn(async () => ({
        scopeId: 'scope-1',
        eventId: 'evt-1',
        runtimeBindingId: 'runtime-1',
        calendarId: 'events',
        calendarDisposition: 'hidden',
        changed: true
      }))
    };
    const operations = {
      pluginOperation: vi.fn(async (input: { pluginId: string; operation: keyof typeof handlers; payload: Record<string, unknown> }, runtime: unknown) => {
        expect(input.pluginId).toBe('official.community-events');
        expect(runtime).toEqual({ runtimeBindingId: 'runtime-1' });
        return (handlers[input.operation] as (payload: unknown) => Promise<unknown>)(input.payload);
      }),
      auditOperatorConsoleSystemAction: vi.fn(async () => undefined)
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });
    const headers = await authenticatedHeaders(server);

    const stateResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/eventsCalendarSubscriptionInfo?calendarId=events&runtimeBindingId=runtime-1',
      headers
    });
    const rotateResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/rotateEventsCalendarSubscriptionToken?calendarId=events&runtimeBindingId=runtime-1',
      headers
    });
    const publishResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/publishEventsCalendar?calendarId=events&runtimeBindingId=runtime-1',
      headers
    });
    const profileOptionsResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/officialEventsProfileOptions?runtimeBindingId=runtime-1',
      headers
    });
    const adoptionOptionsResponse = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/officialEventsAdoptionOptions?runtimeBindingId=runtime-1&profileId=climbing',
      headers
    });
    const terminateResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/terminateOfficialEvent?eventId=evt-1&runtimeBindingId=runtime-1',
      payload: { confirm: true, reason: 'operator requested termination' },
      headers
    });
    const cancellationCleanupRetryResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/retryOfficialEventCancellationCleanup?eventId=evt-1&runtimeBindingId=runtime-1',
      headers
    });
    const calendarHintReplayResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/replayOfficialEventCalendarHint?eventId=evt-1&runtimeBindingId=runtime-1',
      headers
    });
    const hideCalendarResponse = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/official.community-events/scope-1/operations/setOfficialEventCalendarDisposition?eventId=evt-1&runtimeBindingId=runtime-1',
      payload: { calendarDisposition: 'hidden', reason: 'operator removed cancelled event from calendar' },
      headers
    });
    await server.close();

    expect(stateResponse.statusCode).toBe(200);
    expect(rotateResponse.statusCode).toBe(200);
    expect(publishResponse.statusCode).toBe(200);
    expect(profileOptionsResponse.statusCode).toBe(200);
    expect(adoptionOptionsResponse.statusCode).toBe(200);
    expect(terminateResponse.statusCode).toBe(200);
    expect(cancellationCleanupRetryResponse.statusCode).toBe(200);
    expect(calendarHintReplayResponse.statusCode).toBe(200);
    expect(hideCalendarResponse.statusCode).toBe(200);
    expect(publishResponse.json()).toMatchObject({
      publication: {
        subscriptionUrl: 'https://receiver.example/feed.php?token=feed-token',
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
      groupOptions: [{ value: 'event-group@g.us', label: 'Bouldering Crew', eventId: 'evt-incomplete-adoption' }]
    });
    expect(terminateResponse.json()).toMatchObject({
      eventId: 'evt-1',
      status: 'cancelled'
    });
    expect(cancellationCleanupRetryResponse.json()).toMatchObject({
      eventId: 'evt-1',
      status: 'queued',
      rearmedArtifacts: 2
    });
    expect(calendarHintReplayResponse.json()).toMatchObject({
      eventId: 'evt-1',
      status: 'already_sent',
      deliveryKey: 'initial'
    });
    expect(hideCalendarResponse.json()).toMatchObject({
      eventId: 'evt-1',
      calendarDisposition: 'hidden',
      changed: true
    });
    expect(stateResponse.json()).not.toHaveProperty('publicUrl');
    expect(handlers.eventsCalendarSubscriptionInfo).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.rotateEventsCalendarSubscriptionToken).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.publishEventsCalendar).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      calendarId: 'events',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.officialEventsProfileOptions).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.officialEventsAdoptionOptions).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      profileId: 'climbing',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.terminateOfficialEvent).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'runtime-1',
      confirm: true,
      reason: 'operator requested termination'
    });
    expect(handlers.retryOfficialEventCancellationCleanup).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.replayOfficialEventCalendarHint).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'runtime-1'
    });
    expect(handlers.setOfficialEventCalendarDisposition).toHaveBeenCalledWith({
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'runtime-1',
      calendarDisposition: 'hidden',
      reason: 'operator removed cancelled event from calendar'
    });
  });

  it('does not exempt tokenized calendar feeds from operator-console auth', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const registry = new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules());
    const operations = {
      pluginCalendarSubscriptionDocument: vi.fn(async () => ({
        filename: 'scope-1-events.ics',
        mimeType: 'text/calendar; charset=utf-8',
        body: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
      }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/plugins/official.community-events/calendar/runtime-1/scope-1/events.ics?token=calendar-token',
      headers: { host: 'wabp.topomare.de' }
    });
    await server.close();

    expect(response.statusCode).toBe(401);
    expect(operations.pluginCalendarSubscriptionDocument).not.toHaveBeenCalled();
  });

  it('generates language packs under the repo language-packs directory', async () => {
    const repoRoot = makeTempDir();
    const operations = new OperatorConsoleOperationsService(
      {
        ...migratedLanguageDb(),
        pluginInstallation: { findMany: vi.fn(async () => [{
          pluginId: 'example.venue', version: '1.0.0',
          manifestJson: { messageNamespace: 'example.venue', defaultMessages: { 'example.venue.join': 'Join the event.' } }
        }]) }
      } as never,
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }),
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
        displayName: 'Portuguese (Brazil)',
        namespaces: expect.arrayContaining(['example.venue'])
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
      appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }),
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
    expect(app).not.toContain('remoteAccess:');
    expect(app).toContain('language:');
    expect(app).toContain('renderOperatorConsolePage(routedProps)');
    expect(app).toContain('/api/v1/operator-console/session');
    expect(app).not.toContain('/api/v1/operator-console/private-manifest');
    expect(app).toContain('props.page.rendererOptions');
    expect(app).toContain('props.page.controlFilter');
    expect(app).not.toContain("page.id === 'platform-remote-access'");
    expect(app).not.toContain("page.id === 'platform-language'");
    expect(app).not.toContain("page.id === 'accounts'");
    expect(app).not.toContain('CONTROL_PAGE_FILTERS');
  });

  it('routes Container Runtime to a dedicated lifecycle UI', () => {
    const app = operatorClientSource();
    const page = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/runtime/ContainerRuntimePage.tsx'), 'utf8');

    expect(page).toContain('function ContainerRuntimePage');
    expect(app).toContain('containerRuntime:');
    expect(page).toContain('function AccountBotCard');
    expect(page).toContain('function runtimeBotLabel');
    expect(page).toContain('readableDisplayNameForRecord');
    expect(page).toContain('Find a bot');
    expect(page).toContain('data.accounts');
    expect(page).toContain('/api/v1/runtimes/');
    expect(page).toContain('Start with the console');
    expect(page).toContain('runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT');
    expect(page).toContain('/api/v1/operator-console/controls/');
    expect(page).toContain('runtime-panel');
    expect(page).toContain('function LifecycleNotice');
    expect(page).toContain("bot.lifecycle?.status === 'pending'");
    expect(page).toContain('<Switch');
    expect(page).toContain('Use this bot');
    expect(page).toContain('props.runtimeContext.setSelectedRuntimeBindingId(runtime.runtimeBindingId)');
    expect(page).toContain('export function AccountRuntimePanel');
    expect(page).not.toContain('useNavigate');
    expect(page).not.toContain('routeForPage');
    expect(page).not.toContain('bot-overview');
    expect(page).not.toContain('Platform Actions');
    expect(page).not.toContain('Persistent Volumes');
    expect(page).not.toContain('data.platformActions');
    expect(page).not.toContain('props.service.actions');
    expect(page).not.toContain('StringListInput');
    expect(page).not.toContain('function actionIdsForService');
    expect(page).not.toContain('function platformActionIds');
    expect(page).not.toContain("'compose.bot.start'");
    expect(page).not.toContain("'compose.worker.start'");
    expect(page).not.toContain("'compose.operator-console.restart'");
    expect(page).not.toContain('runOperatorAction(props.action.id');
  });

  it('routes generic account labels through readable display-name helpers', () => {
    const valueHelper = readFileSync(path.resolve('src/platform/operatorConsole/client/src/components/value.tsx'), 'utf8');
    const builderHost = readFileSync(path.resolve('src/platform/operatorConsole/client/src/builders/OperatorControlBuilderHost.tsx'), 'utf8');

    expect(valueHelper).toContain('export function readableDisplayNameForRecord');
    expect(valueHelper).toContain('normalizeLabelPlaceholderCandidates');
    expect(valueHelper).toContain('record.principalDisplayName');
    // The Bot Profile page no longer lists role assignments: roles moved to the plugins that own them (12-04).
    expect(builderHost).toContain('readableDisplayNameForRecord(account)');
  });

  it('has no provider method catalog or policy page, client types or API', () => {
    const app = operatorClientSource();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(() => readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/platform/ProvidersPage.tsx'), 'utf8')).toThrow();
    expect(() => readFileSync(path.resolve('src/platform/operatorConsole/providerMethodService.ts'), 'utf8')).toThrow();
    expect(app).not.toContain('ProviderMethod');
    expect(app).not.toContain('/api/v1/providers/method-catalog');
    expect(modules).not.toContain('/api/v1/providers/method-catalog');
    expect(modules).not.toContain('/api/v1/providers/work-items');
    expect(modules).not.toContain('provider-method-policy');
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
    const eventsControls = readFileSync(path.resolve('.cache/official-plugin-tests/community-events/src/controls.ts'), 'utf8');
    const assistantControls = readFileSync(path.resolve('src/plugins/official/nl-assistant/controls.ts'), 'utf8');
    const schemaForm = readFileSync(path.resolve('src/platform/operatorConsole/client/src/components/SchemaForm.tsx'), 'utf8');
    const guidedBuilder = readFileSync(path.resolve('src/platform/operatorConsole/client/src/components/GuidedBuilder.tsx'), 'utf8');
    const pluginsPage = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/plugins/PluginsPage.tsx'), 'utf8');
    const scopesPage = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/groups/ScopesPage.tsx'), 'utf8');
    const builderHost = readFileSync(path.resolve('src/platform/operatorConsole/client/src/builders/OperatorControlBuilderHost.tsx'), 'utf8');
    const builderRegistry = readFileSync(path.resolve('src/platform/operatorConsole/client/src/builders/operatorControlBuilderRegistry.tsx'), 'utf8');
    const operationsService = readFileSync(path.resolve('src/platform/operatorConsole/operationsService.ts'), 'utf8');
    const eventsConsoleProvider = readFileSync(path.resolve('.cache/official-plugin-tests/community-events/src/consoleOperations.ts'), 'utf8');
    const pluginGroupDirectory = readFileSync(path.resolve('src/platform/operatorConsole/pluginConsoleGroupDirectory.ts'), 'utf8');
    const botRuntimeMain = readFileSync(path.resolve('src/runtime/accountRuntime/main.ts'), 'utf8');
    const agents = readFileSync(path.resolve('AGENTS.md'), 'utf8');
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('/api/v1/plugin-store');
    expect(app).toContain('function PluginsPage');
    expect(app).toContain("mode: 'catalog' | 'installed'");
    expect(app).toContain('WABS');
    expect(app).toContain('Installed (');
    expect(app).toContain('Registries');
    expect(app).toContain('Sources');
    expect(app).toContain('function RegistriesPanel');
    expect(app).toContain('/api/v1/plugin-store/registries');
    expect(app).toContain('Add plugin source');
    expect(app).toContain('function PluginSideloadForm');
    expect(pluginsPage).toContain('<PluginSideloadForm');
    expect(modules).toContain('/api/v1/plugins/sideload');
    expect(app).toContain('Install source');
    expect(modules).toContain("path: wabsPath");
    expect(modules).toContain("path: installedPluginsPath");
    expect(app).not.toContain('Downloaded Plugins');
    expect(app).not.toContain("path: '/plugin-settings'");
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
    expect(pluginsPage).toContain("result.kind === 'removing'");
    expect(pluginsPage).toContain('/api/v1/plugins/removal/abandon-batch');
    expect(pluginsPage).toContain('Removal drain blockers');
    expect(pluginsPage).toContain('Search consumer or process ID');
    expect(pluginsPage).toContain('Abandon drain proof');
    expect(pluginsPage).toContain("props.plugin.removalPending === true ? 'Continue plugin removal' : 'Remove plugin'");
    expect(pluginsPage).toContain('purgeData: props.plugin.removalPending === true ? props.plugin.removalPurgeData === true : purgeData');
    expect(app).toContain('function PluginConfigEditor');
    expect(app).toContain("withQueryParams('/api/v1/operator-console/controls'");
    expect(app).toContain('runtimeBindingId: props.runtimeBindingId');
    expect(app).toContain('SchemaForm');
    expect(app).toContain('inlineBuilderControlsFor');
    expect(app).toContain('pluginSettingsSections(pluginControls.filter(row => !integrationControls.has(row.descriptor.id)).map(');
    // The sections a package declares list every control: integration settings must not also show in their own section.
    expect(app).toContain('section.controlIds.filter(id => !permissionToggles.has(id) && !integrationControls.has(id))');
    // A section that is one console view shows the view's own title, not a second heading above it.
    expect(app).toContain("&& !(page.id === 'general' && item === items[0]) && !titledPanel(item)");
    expect(app).toContain('This plugin has no settings here.');
    expect(scopesPage).toContain('href={withQueryParams(pluginSettingsPath(pluginId), { runtimeBindingId: props.runtimeBindingId, scopeId })}');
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
    expect(guidedBuilder).toContain('Add condition');
    expect(guidedBuilder).toContain("templateActivation === 'when-condition-used'");
    expect(guidedBuilder).toContain('Edit conditional text');
    expect(guidedBuilder).toContain('Then show');
    expect(guidedBuilder).toContain('Otherwise show');
    expect(guidedBuilder).toContain('Remove all text');
    expect(guidedBuilder).toContain('aria-live="polite"');
    expect(guidedBuilder).toContain('validateConditionalTemplateSyntax(props.value)');
    expect(guidedBuilder).toContain('templateValidationIssues(event.target.value, allowedTokens, active, templateActivation)');
    expect(guidedBuilder).toContain("activation !== 'when-condition-used'");
    expect(guidedBuilder).toContain('No output — runtime rejects this result');
    expect(app).not.toContain("props.pluginId === 'official.community-events'");
    expect(app).not.toContain("props.pluginId === 'official.nl-assistant'");
    expect(eventsControls).toContain("builderId: 'official.community-events.event-profiles.v1'");
    expect(eventsControls).not.toContain("builderId: 'official.community-events.calendar-subscription.v1'");
    expect(eventsControls).toContain('Adopt an existing WhatsApp poll or event group');
    expect(eventsControls).not.toContain('poll/group pair');
    expect(eventsControls).toContain("options: '/api/v1/plugins/official.community-events/adoptions/:scopeId/options'");
    expect(eventsControls).toContain("options: '/api/v1/plugins/official.community-events/profiles/:scopeId/options'");
    expect(eventsControls).toContain("calendarState: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId'");
    expect(eventsControls).toContain("publish: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/publish'");
    expect(eventsControls).toContain("rotateToken: '/api/v1/plugins/official.community-events/calendar/:scopeId/:calendarId/token'");
    expect(eventsControls).toContain("terminate: '/api/v1/plugins/official.community-events/events/:scopeId/:eventId/terminate'");
    expect(eventsControls).toContain("retryCancellationCleanup: '/api/v1/plugins/official.community-events/events/:scopeId/:eventId/cancellation-cleanup/retry'");
    expect(eventsControls).toContain("calendarHintReplay: '/api/v1/plugins/official.community-events/events/:scopeId/:eventId/calendar-hint/replay'");
    expect(eventsControls).not.toContain("state: '/api/v1/plugins/official.community-events/calendar/:scopeId'");
    expect(assistantControls).toContain("builderId: 'official.nl-assistant.reply-mode.v1'");
    expect(builderHost).toContain('Every current member');
    expect(builderHost).toContain('key={operatorControlBuilderKey(builderId, props.context)}');
    expect(builderHost).toContain('Access through group membership was not saved');
    expect(builderHost).toContain('Give access to current members of the groups covered by this Bot Profile.');
    expect(builderHost).toContain('Not applied yet');
    expect(builderHost).toContain('explicit grants');
    expect(builderHost).toContain('Apply permission changes');
    expect(builderHost).not.toContain('applyPermissionSelection(false, next)');
    expect(builderHost).toContain('permissionConfirmOpen.current = true');
    expect(builderHost).not.toContain('key={`${index}-${choice.id}`}');
    expect(builderHost).not.toContain('key={`${index}-${responseClass.id}`}');
    expect(builderHost).not.toContain('key={`${index}-${option.id}`}');
    expect(builderHost).not.toContain('<Statistic title="Scheduled"');
    expect(builderHost).not.toContain('<span>Shared secret</span>');
    expect(builderHost).toContain('reloadControls: false');
    expect(builderHost).not.toContain('Edit calendar names and other wording in Messages.');
    expect(app).toContain('throw error;');
    expect(builderHost).not.toContain('setSubgroupTitle');
    expect(builderHost).not.toContain('Poll message ID');
    expect(builderHost).not.toContain('Event group ID');
    expect(builderHost).not.toContain('Poll and group');
    expect(eventsConsoleProvider).toContain("mode: z.enum(['poll', 'group'])");
    // Events operations reach the plugin through the shared operation route, with no events code in the host.
    expect(operationsService).not.toContain('officialEventsAdoptionOptions');
    expect(eventsConsoleProvider).toContain('const reconciliationAuditTarget = parsed.eventId ? { eventId: parsed.eventId } : {}');
    expect(eventsConsoleProvider).toContain("event.origin !== 'adopted_group'");
    expect(operationsService).not.toContain('officialEventsProfileOptions');
    expect(operationsService).not.toContain('terminateOfficialEvent');
    expect(operationsService).not.toContain('retryOfficialEventCancellationCleanup');
    expect(operationsService).not.toContain('replayOfficialEventCalendarHint');
    expect(operationsService).not.toContain('setOfficialEventCalendarDisposition');
    expect(pluginGroupDirectory).toContain("messageType: 'poll_creation'");
    expect(operationsService).not.toContain("plugins/official/community-events/");
    expect(operationsService).toContain("executePluginConsoleOperation");
    expect(operationsService).not.toContain("mode: z.enum(['poll', 'group', 'pair'])");
    expect(botRuntimeMain).not.toContain('plugins/official/community-events/');
    expect(botRuntimeMain).toContain('input.pluginExternalActions.execute(actionId, body)');
    expect(botRuntimeMain).toContain('sendText: (chatId, text, options) => transport.sendText(chatId, text, options)');
    expect(botRuntimeMain).not.toContain("mode: z.enum(['poll', 'group', 'pair'])");
    expect(modules).not.toContain('/events/:scopeId/:eventId/calendar-hint/replay');
    expect(modules).toContain("'/api/v1/plugins/:pluginId/:scopeId/operations/:operation'");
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
    expect(app).toContain('Search by name, label, or ID');
    expect(app).not.toContain('function ResourceTable');
    expect(app).not.toContain('ResourceTable rows=');
    expect(modules).not.toContain("kind: 'table'");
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
    expect(css).toContain('background: var(--m-bg) !important;');
    expect(css).toContain('.ant-drawer-content');
    expect(css).toContain('.ant-menu-dark');
    expect(css).toContain('.resource-list-item');
    expect(css).toContain('.operator-sider .ant-layout-sider-children');
    expect(css).toContain('height: 100vh;');
    expect(css).toContain('.operator-workbench-rail');
    // #372 (12-10): the workbench rail sits below the header, whatever its height.
    expect(css).toContain('max-height: calc(100vh - var(--operator-header-height, 64px) - 40px);');
    expect(css).toContain('overscroll-behavior: contain;');
    expect(css).toContain('.operator-nav-menu.ant-menu-inline .ant-menu-submenu-title .ant-menu-submenu-arrow');
    expect(css).toContain('padding-inline-end: 44px !important;');
    expect(app).not.toContain('className="data-table"');
  });

  it('keeps plugin developer actions out of normal plugin management', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('Plugin Sideload');
    expect(modules).toContain("path: '/plugins/sideload'");
    expect(app).not.toContain('Action Runner');
    expect(modules).not.toContain("path: '/bot/developer/actions'");
    expect(app).not.toContain("props.mode === 'pluginCatalog' ? <ActionRunner");
    expect(css).toContain('.login-card');
  });

  it('uses account and section navigation and omits page-title remote badges', () => {
    const layout = readFileSync(path.resolve('src/platform/operatorConsole/client/src/layout/OperatorLayout.tsx'), 'utf8');
    const topContextBar = readFileSync(path.resolve('src/platform/operatorConsole/client/src/layout/TopContextBar.tsx'), 'utf8');
    const paths = readFileSync(path.resolve('src/platform/operatorConsole/client/src/app/paths.ts'), 'utf8');
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(layout).not.toContain('<AccountsRail');
    expect(layout).toContain("activePage?.contextPicker === 'crew'");
    expect(layout.match(/<Sider\s/g)).toHaveLength(1);
    expect(layout).not.toContain('RuntimeContextControls');
    expect(layout).toContain('page.workspace');
    expect(layout).toContain('props.pages.filter(page => !page.navHidden)');
    expect(layout).toContain('operator-local-nav');
    expect(layout).not.toContain('page?.navGroup ? navGroupKey(page.navGroup.id) : undefined');
    expect(layout).not.toContain('page?.navGroup && page.navSection ? navSectionKey(page.navGroup.id, page.navSection.id, page.navParentId) : undefined');
    expect(layout).not.toContain("pageItem('database')");
    expect(layout).not.toContain("label: 'Runtime'");
    expect(layout).toContain('operator-mobile-nav');
    expect(paths).not.toContain('EXPLICIT_PAGE_PATHS');
    expect(paths).toContain('page.path.startsWith');
    expect(modules).toContain("platform: { id: 'platform', label: 'Platform'");
    expect(modules).toContain("path: '/platform/whatsapp-accounts-providers'");
    expect(modules).toContain("path: '/plugins/sideload'");
    expect(topContextBar).not.toContain('<Tag');
    expect(topContextBar).not.toContain('props.manifest.remote.mode');
  });

  it('renders expanded scope dump data in the operator-console scopes page', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');
    const scopesPage = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/groups/ScopesPage.tsx'), 'utf8');
    const pluginSettingsWorkspace = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/runtime/PluginSettingsWorkspace.tsx'), 'utf8');

    expect(app).not.toContain('function GroupsPage');
    expect(app).toContain('function GroupsMovedToChats');
    expect(app).toContain('function ScopesPage');
    expect(app).not.toContain('function GroupHierarchy');
    expect(app).not.toContain('function BulkNativeControlsCard');
    expect(app).toContain('function GroupDetailWorkspace');
    expect(app).not.toContain('function GroupDetailDrawer');
    expect(app).toContain("/api/v1/groups/tree");
    expect(app).toContain('function CreateCommunityChildGroupDrawer');
    expect(app).toContain('/api/v1/communities/${encodeURIComponent(props.parentCommunity.chatId)}/groups');
    expect(app).toContain('name="creatorParticipantIdentityId"');
    expect(app).toContain('label="Post-link attendees"');
    expect(app).not.toContain('name="parentCommunityChatId"');
    // The Groups registry page and its registry-status tab (with the community inheritance switch) were retired
    // on 12-04: the groups route redirects to Chats, where a group's Bot Profiles are kept.
    expect(app).not.toContain('function GroupRegistryPage');
    expect(app).not.toContain('function ManagementTab');
    expect(app).not.toContain('Stop managing');
    expect(app).not.toContain('Start managing');
    expect(app).not.toContain('/management-mode');
    expect(app).toContain('Inherited from');
    expect(app).not.toContain('group.communityMap');
    expect(app).not.toContain('bulkMemberLiveDetails');
    expect(app).toContain('stringOptionsByPath={nativeControlStringOptions(descriptor, props.live, draft)}');
    expect(app).toContain('nativeControlStatesWithCatalogDescriptors(props.nativeControls?.controls ?? [], props.catalogControls)');
    expect(app).toContain('nativeCatalogControls={nativeCatalog.data?.controls}');
    expect(app).toContain('catalogControls={props.nativeCatalogControls}');
    expect(app).toContain('const draftResetKey = nativeControlDraftResetKey(props.control, props.defaultValue);');
    expect(app).toContain('}, [draftResetKey]);');
    expect(app).toContain('function widOptionsForNativeControl');
    expect(app).toContain('memberOptionPathsForNativeControl(control)');
    expect(app).toContain('optionsByPath[path] = options');
    expect(app).toContain('optionFilterProp="label"');
    expect(app).toContain('WhatsApp did not answer');
    // Live-detail feedback lives in the WhatsApp info pane: a retry on failure, the error and warnings under Technical details.
    expect(app).toContain("message={participants ? 'WhatsApp did not answer. Showing the last verified details.' : 'WhatsApp did not answer'}");
    expect(app).toContain('action={<Button onClick={retry}>Retry</Button>}');
    expect(app).toContain('{live?.liveError ? <Typography.Text>{live.liveError}</Typography.Text> : null}');
    expect(app).toContain('live?.liveWarnings?.map(warning =>');
    expect(app).toContain('loading={props.loading} refresh={retry}');
    expect(app).toContain("label: 'Refresh from WhatsApp'");
    expect(app).toContain('{ signal: request.signal }');
    expect(app).not.toContain('Refresh live details to load native WhatsApp controls.');
    expect(app).toContain('Add to a Bot Profile');
    expect(modules).toContain('Groups & Communities');
    expect(modules).toContain('/api/v1/groups/:chatId/enrollment');
    expect(modules).toContain('/api/v1/groups/:chatId/scopes/:scopeId');
    expect(app).toContain("/api/v1/scopes");
    expect(app).toContain("/api/v1/scopes/tree");
    expect(app).toContain('WorkbenchLayout');
    expect(app).toContain('EntityWorkspace');
    expect(app).toContain('function ScopeDetail');
    expect(scopesPage).toContain('function ScopeHierarchy');
    expect(scopesPage).toContain('className="full-width scope-hierarchy-panel"');
    expect(scopesPage).toContain('selectedKeys={props.selectedScopeId ? [props.selectedScopeId] : []}');
    expect(scopesPage).toContain('onSelect={(keys) =>');
    expect(scopesPage).toContain('aria-label="Rename"');
    expect(scopesPage).toContain('function RenameScopeDrawer');
    expect(scopesPage).toContain("actionId: 'scope.rename'");
    expect(scopesPage).toContain('Save name');
    expect(scopesPage).toContain('disabled={!trimmedName || trimmedName === scopeName}');
    expect(scopesPage).toContain('Delete this Bot Profile');
    expect(scopesPage).toContain('label={`Type ${scopeName} to confirm`}');
    expect(scopesPage).toContain('body: { scopeId, confirm: true }');
    expect(scopesPage).toContain('disabled={confirmationText.trim() !== scopeName.trim()}');
    expect(scopesPage).not.toContain('<Card title="Scope Tree">');
    expect(scopesPage).not.toContain("preferredColumns={['id', 'kind', 'name'");
    expect(scopesPage).not.toContain("setFieldValue('scopeId'");
    expect(app).toContain('Community member archive access');
    expect(app).not.toContain('Command history fetch');
    expect(scopesPage).toContain("withQueryParams('/bots/profile-replies', {");
    expect(scopesPage).toContain('Edit profile replies and notices');
    expect(app).toContain('function ArchiveEntryPolicy');
    expect(app).toContain('Enabled by the account policy');
    expect(app).not.toContain('Global toggle enabled: /history fetch is on for all archived groups.');
    expect(app).toContain('Leave empty to keep messages forever.');
    expect(scopesPage).toContain('pluginSettingsPath(pluginId)');
    expect(scopesPage).not.toContain('function PluginConfigEditor');
    const toggle = readFileSync(path.resolve('src/platform/operatorConsole/client/src/pages/plugins/ProfilePluginToggle.tsx'), 'utf8');
    expect(scopesPage).toContain('<ProfilePluginToggle');
    expect(pluginSettingsWorkspace).toContain('<ProfilePluginToggle');
    expect(pluginSettingsWorkspace).not.toContain('PluginDetailPage');
    expect(toggle).toContain("actionId: enabled ? 'plugin.enable' : 'plugin.disable',");
    expect(toggle).toContain('body: { pluginId, scopeId }, confirm: true,');
    expect(app).toContain('function PluginRelatedActions');
    expect(app).toContain('body: { ...(action.defaultInput ?? {}), scopeId: props.scopeId }');
    expect(app).toContain('function relatedControlActions');
    expect(scopesPage).toContain('function DuplicateScopeDrawer');
    expect(scopesPage).toContain("actionId: 'scope.duplicate'");
    expect(scopesPage).toContain('icon={<Copy size={15} />}');
    expect(scopesPage).toContain("selectedScopeKind === 'GLOBAL'");
    expect(scopesPage).toContain('name: `${sourceName} copy`');
    expect(scopesPage).toContain('copyPlugins: true');
    expect(scopesPage).toContain('copyLanguage: true');
    expect(scopesPage).toContain('copyArchivePolicy: true');
    expect(scopesPage).not.toContain('copyGroups: false');
    expect(scopesPage).not.toContain('copyAccess: false');
    expect(scopesPage).toContain('copyIdentityPluginConfig: false');
    expect(scopesPage).not.toContain('Direct group attachments will be shared');
    expect(scopesPage).not.toContain('Current access grants will be copied');
    expect(scopesPage).toContain('Children, plugin data, quotas, flow sessions, assistant threads, rate limits, audits, and history are never copied.');
    expect(scopesPage).not.toContain('JSON.stringify(values');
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
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain("withQueryParams('/api/v1/groups/tree', { runtimeBindingId, includeInactive: true })");
    expect(app).toContain('function ArchiveHistoryBackfillCard');
    expect(app).toContain('Fetch older messages');
    expect(app).toContain('maxTagCount="responsive"');
    expect(css).toContain('width: min(420px, calc(100vw - 64px));');
    expect(app).toContain('Fetch private messages');
    expect(app).toContain('onReplayKnownPrivate');
    expect(app).toContain('await runHistoryReplay(');
    expect(app).toContain('Groups covered by a Bot Profile');
    expect(app).toContain('Private messages');
    expect(app).not.toContain('Unscoped conversations');
    expect(app).toContain('function ArchiveChatRow');
    expect(app).toContain('archive-chat-sections');
    expect(app).toContain('filterArchiveSections');
    expect(app).toContain('chatQuery');
    expect(app).toContain('sameArchiveFilters');
    expect(app).toContain("actionId: 'chatArchive.replayNow'");
    expect(app).toContain("type HistoryReplayMode = 'allKnownNonEmptyChats' | 'knownPrivateChats'");
    expect(app).toContain("'knownPrivateChats'");
    expect(app).toContain('selectedHistoryChatIds');
    expect(app).toContain('archiveHistoryCandidates(archive.data?.historyCandidates');
    expect(app).toContain('archiveHistoryGroupOptions');
    expect(app).toContain('archive-history-backfill-select');
    expect(app).toContain('archive-history-candidate-section');
    expect(app).toContain('<StringListInput');
    expect(app).toContain('archiveChatSections(groupTree.data, chats)');
    expect(app).toContain('sortArchiveChatSections(archiveChatSections(groupTree.data, chats), chatSort)');
    expect(app).toContain('Retired Children Groups');
    expect(app).toContain('Retired Standalone Groups');
    expect(modules).not.toContain('/api/v1/plugins/official.send-group-history/');
    expect(app).not.toContain('Promise.all(groups.map');
    expect(app).not.toContain('historyDisplayNameTemplate');
    expect(app).not.toContain('/api/v1/groups?filter=ENROLLED');
    expect(app).not.toContain('/api/v1/chat/archive-replay');
    expect(app).not.toContain('Community Grouping');
    expect(app).not.toContain('communityRows');
    expect(app).not.toContain('communityDisplayName ??');
    expect(app).not.toContain('communityName ??');
    // Archive navigation still clears the legacy filter on account changes.
    expect(app).not.toMatch(/\.(?:get|set|has)\(\s*['"]communityId['"]\s*[),]/);
    expect(readFileSync(path.resolve('src/platform/operatorConsole/client/src/app/accountSelection.ts'), 'utf8')).toContain("'groupId', 'communityId', 'cursor'");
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

  it('preflights configured history formats sequentially for groups covered by the selected scope', async () => {
    const operations = historyConsoleHarness([{ chatId: 'group@g.us', displayName: 'Principal' }]);
    const renderedFormats: string[] = [];
    vi.spyOn(ChatArchiveExportService.prototype, 'exportChatSet').mockImplementation(async (input) => {
      renderedFormats.push(input.format ?? 'pdf');
      if (input.format === 'pdf') {
        return {
          format: 'pdf' as const,
          documents: [{
            filename: 'principal-archive.pdf',
            mimeType: 'application/pdf',
            buffer: { length: 441 * 1024 * 1024 } as Buffer,
            messageCount: 23,
            chatTitle: 'Principal',
            format: 'pdf' as const
          }],
          messageCount: 23,
          chatTitle: 'Principal',
        };
      }
      const htmlBuffer = Buffer.from('<html>internally paginated history</html>');
      const coverage = {
        completeness: 'partial' as const,
        totalMessageCount: 30,
        includedMessageCount: 23,
        omittedMessageCount: 7,
        includedRange: {
          firstMessageAt: new Date('2026-07-08T00:00:00.000Z'),
          lastMessageAt: new Date('2026-07-30T00:00:00.000Z')
        },
        omittedRange: {
          firstMessageAt: new Date('2026-07-01T00:00:00.000Z'),
          lastMessageAt: new Date('2026-07-07T00:00:00.000Z')
        },
        overflowStrategy: 'truncate_oldest' as const
      };
      return {
        format: 'html' as const,
        documents: [{
          filename: 'principal-archive.html',
          mimeType: 'text/html; charset=utf-8',
          buffer: htmlBuffer,
          messageCount: 23,
          chatTitle: 'Principal',
          format: 'html' as const,
          coverage
        }],
        messageCount: 23,
        chatTitle: 'Principal',
        coverage
      };
    });

    const result = await pluginCall(operations, 'official.send-group-history', 'sendGroupHistoryExportPreflight', {
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      formats: ['html', 'pdf'],
      historyDays: 7
    });

    expect(renderedFormats).toEqual(['html', 'pdf']);
    expect(result).toMatchObject({
      chatId: 'group@g.us',
      displayName: 'Principal',
      maxDocumentBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      results: [
        {
          status: 'ready',
          format: 'html',
          filename: 'principal-archive.html',
          sizeBytes: Buffer.byteLength('<html>internally paginated history</html>'),
          aggregateBytes: Buffer.byteLength('<html>internally paginated history</html>'),
          largestDocumentBytes: Buffer.byteLength('<html>internally paginated history</html>'),
          documentCount: 1,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
          messageCount: 23,
          coverage: {
            completeness: 'partial',
            totalMessageCount: 30,
            includedMessageCount: 23,
            omittedMessageCount: 7,
            includedRange: {
              firstMessageAt: '2026-07-08T00:00:00.000Z',
              lastMessageAt: '2026-07-30T00:00:00.000Z'
            },
            omittedRange: {
              firstMessageAt: '2026-07-01T00:00:00.000Z',
              lastMessageAt: '2026-07-07T00:00:00.000Z'
            },
            overflowStrategy: 'truncate_oldest'
          }
        },
        {
          status: 'too_large',
          format: 'pdf',
          sizeBytes: 441 * 1024 * 1024,
          aggregateBytes: 441 * 1024 * 1024,
          largestDocumentBytes: 441 * 1024 * 1024,
          documentCount: 1,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
          messageCount: 23
        }
      ]
    });
    expect(ChatArchiveExportService.prototype.exportChatSet).toHaveBeenCalledWith(expect.objectContaining({
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      overflowStrategy: 'truncate_oldest',
      since: expect.any(Date)
    }));
  });

  it('refuses send-history preflight outside the selected scope before rendering exports', async () => {
    const operations = historyConsoleHarness([]);
    const exportChatSet = vi.spyOn(ChatArchiveExportService.prototype, 'exportChatSet');

    await expect(pluginCall(operations, 'official.send-group-history', 'sendGroupHistoryExportPreflight', {
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      chatId: 'outside@g.us',
      formats: ['pdf'],
      historyDays: null
    })).rejects.toMatchObject({ statusCode: 404 });
    expect(exportChatSet).not.toHaveBeenCalled();
  });

  it('keeps archive policy, downloads and the rich HTML view without the old transcript browser', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(modules).toContain("exportApiPath: '/api/v1/chat/archive-export'");
    expect(modules).toContain("pageLocationApiPath: '/api/v1/chat/archive/page-location'");
    expect(modules).toContain("server.get('/api/v1/chat/archive/page-location'");
    expect(app).toContain("'/api/v1/chat/archive/messages'");
    expect(app).not.toContain('function ArchiveTranscriptWorkbench');
    expect(app).not.toContain('View transcript');
    expect(app).toContain('Open in Chats');
    expect(app).toContain('archiveCursorStack');
    expect(app).toContain('useLocation');
    expect(app).toContain('useState<ArchiveChatSort>(DEFAULT_ARCHIVE_CHAT_SORT)');
    expect(app).toContain('aria-label="Sort archived chats"');
    expect(app).toContain("{ value: 'last-message-desc', label: 'Most recently updated' }");
    expect(app).toContain("{ value: 'last-message-asc', label: 'Least recently updated' }");
    expect(app).toContain('archiveRichHtmlUrl({');
    expect(app).toContain('const exportApiPath = normalizeArchiveExportApiPath(rendererOptions.exportApiPath);');
    expect(app).toContain('exportApiPath={exportApiPath}');
    expect(app).toContain('archiveExportUrl({');
    expect(app).toContain('aria-label="Open rich HTML archive"');
    expect(app).toContain('Open rich HTML');
    expect(app).not.toContain('Retained Technical Diagnostics');
    expect(app).not.toContain('function ArchiveDiagnostics');
    expect(app).toContain('target="_blank"');
    expect(app).toContain('rel="noopener noreferrer"');
    expect(app).not.toContain("window.open(exportUrl('html', 'inline')");
    expect(app).not.toContain("params.set('disposition', disposition)");
    expect(app).toContain('window.location.assign(exportUrl())');
    expect(app).toContain("{ value: 'html'");
    expect(app).toContain("{ value: 'pdf'");
    expect(app).toContain("{ value: 'txt'");
    expect(app).toContain("{ value: 'json'");
    expect(app).toContain('Complete archive');
    expect(app).toContain('Partial archive — keep newest');
    expect(app).toContain('Partial archive — keep oldest');
    expect(app).toContain("return 'truncate_oldest'");
    expect(app).toContain("return 'truncate_newest'");
    expect(app).toContain('aria-label="Download chat archive"');
    expect(app).toContain('function ArchivePolicy');
    expect(app).toContain("api('/api/v1/chat/archive-policy'");
    expect(app).toContain('Archive every managed group');
    expect(app).toContain('Let community members read their groups');
    expect(app).toContain('scopePolicies: asRecord(record.scopePolicies)');
    expect(app).toContain('Leave empty to keep messages forever.');
    expect(app).toContain('Also archive these Bot Profiles');
    expect(app).not.toContain('data-chat-archive-download-open');
    expect(app).not.toContain('downloadAndOpenChatArchive');
    expect(modules).toContain("server.get('/api/v1/chat/archive/messages'");
    expect(modules).toContain("server.get('/api/v1/chat/archive/messages/:searchDocumentId'");
    expect(modules).toContain("transcriptApiPath: '/api/v1/chat/archive/messages'");
    expect(css).toContain('.archive-transcript-message');
    expect(css).toContain('.log-block');
  });

  it('serves scope dump data from the scopes API route', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const operations = {
      scopesList: vi.fn(async () => [{
        id: 'scope-1',
        name: 'Ops',
        kind: 'SINGLE_GROUP',
        groupCount: 1
      }]),
      scopeConsoleDetail: vi.fn(async () => ({
        id: 'scope-1',
        name: 'Ops',
        kind: 'SINGLE_GROUP',
        pluginInstances: [{ pluginId: 'official.doas', enabled: true }]
      })),
      scopesDump: vi.fn(async () => [{
        id: 'scope-1',
        name: 'Ops',
        kind: 'SINGLE_GROUP',
        pluginInstances: [{ pluginId: 'official.doas', enabled: true }]
      }])
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });

    const headers = await authenticatedHeaders(server);
    const response = await server.inject({ method: 'GET', url: '/api/v1/scopes', headers });
    const list = await server.inject({ method: 'GET', url: '/api/v1/scopes/list', headers });
    const detail = await server.inject({
      method: 'GET',
      url: '/api/v1/scopes/detail?runtimeBindingId=runtime-1&scopeId=scope-1',
      headers
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([expect.objectContaining({
      id: 'scope-1',
      pluginInstances: [expect.objectContaining({ pluginId: 'official.doas' })]
    })]);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ id: 'scope-1', groupCount: 1 })]);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual(expect.objectContaining({
      id: 'scope-1',
      pluginInstances: [expect.objectContaining({ pluginId: 'official.doas' })]
    }));
    expect(operations.scopesDump).toHaveBeenCalledOnce();
    expect(operations.scopesList).toHaveBeenCalledOnce();
    expect(operations.scopeConsoleDetail).toHaveBeenCalledOnce();
  });

  it('declares and dispatches safe scope duplication with strict confirmation and defaults', async () => {
    const descriptor = OPERATOR_CONSOLE_ACTIONS.find((action) => action.id === 'scope.duplicate');
    expect(descriptor).toMatchObject({
      mutation: 'durable',
      dangerous: true,
      permission: 'group.scope.manage',
      runtime: 'operator-console',
      confirmation: { required: true },
      defaultInput: {
        copyPlugins: true,
        copyLanguage: true,
        copyArchivePolicy: true,


        copyIdentityPluginConfig: false
      }
    });
    expect(descriptor?.inputSchema?.properties).toMatchObject({
      sourceScopeId: { type: 'string', required: true },
      name: { type: 'string', required: true },


      confirm: { type: 'boolean', required: true }
    });

    expect(descriptor?.inputSchema?.properties).not.toHaveProperty('copyGroups');
    expect(descriptor?.inputSchema?.properties).not.toHaveProperty('copyAccess');
    const duplicate = vi.spyOn(ScopeDuplicationService.prototype, 'duplicate').mockResolvedValue({
      scope: {
        id: 'scope-copy',
        whatsAppAccountId: 'docker-local',
        parentScopeId: 'scope-parent',
        kind: BotProfileKind.SINGLE_GROUP,
        name: 'Ops copy'
      },
      sourceScopeId: 'scope-source',
      options: {
        copyPlugins: true,
        copyLanguage: true,
        copyArchivePolicy: true,
        copyGroups: false,
        copyAccess: false,
        copyIdentityPluginConfig: false
      },
      counts: {
        pluginInstances: 2,
        pluginIdentityConfigs: 0,
        languagePackInstallations: 1,
        localePreferences: 1,
        scopeGroups: 0,
        roleAssignments: 0,
        permissionOverrides: 0,
        archiveScopePolicies: 1,
        archiveScopeEnrollments: 1
      }
    });
    const db = {
      ...runtimeBindingDb(),
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, appConfig({
      WHATSAPP_ACCOUNT_ID: 'docker-local'
    }), process.cwd(), { identityAddresses: operatorConsoleIdentityAddresses() });
    (operations as unknown as {
      runtimeConfigForRuntime: () => { chatArchivePolicy: () => Promise<ChatArchivePolicy> };
    }).runtimeConfigForRuntime = () => ({
      chatArchivePolicy: vi.fn(async () => ({
        scopeIds: ['scope-source'],
        scopePolicies: { 'scope-source': { includeBotMessages: true } }
      }))
    });

    await expect(operations.executeOperatorConsoleAction('scope.duplicate', {
      sourceScopeId: 'scope-source',
      name: 'Ops copy',
      runtimeBindingId: 'docker-local'
    })).rejects.toMatchObject({ statusCode: 409 });
    await expect(operations.executeOperatorConsoleAction('scope.duplicate', {
      sourceScopeId: 'scope-source',
      name: 'Ops copy',
      runtimeBindingId: 'docker-local',
      confirm: true,
      unexpected: true
    })).rejects.toThrow();

    await expect(operations.executeOperatorConsoleAction('scope.duplicate', {
      sourceScopeId: 'scope-source',
      name: 'Ops copy',
      runtimeBindingId: 'docker-local',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      actionId: 'scope.duplicate',
      result: {
        scope: { id: 'scope-copy' },
        counts: { pluginInstances: 2, scopeGroups: 0 }
      }
    });
    expect(duplicate).toHaveBeenCalledWith({
      sourceScopeId: 'scope-source',
      name: 'Ops copy',
      copyPlugins: true,
      copyLanguage: true,
      copyArchivePolicy: true,
      copyGroups: false,
      copyAccess: false,
      copyIdentityPluginConfig: false
    }, {
      actorIdentityId: 'operator-console-actor',
      actorWid: `topomare-${TEST_CONSOLE_OWNER_USER_ID}@system`,
      archivePolicy: {
        scopeIds: ['scope-source'],
        scopePolicies: { 'scope-source': { includeBotMessages: true } }
      }
    });
  });

  it('declares and dispatches scope rename for selected non-global scopes', async () => {
    const descriptor = OPERATOR_CONSOLE_ACTIONS.find((action) => action.id === 'scope.rename');
    expect(descriptor).toMatchObject({
      mutation: 'durable',
      dangerous: false,
      permission: 'group.scope.manage',
      runtime: 'operator-console'
    });
    expect(descriptor?.inputSchema?.properties).toMatchObject({
      runtimeBindingId: { type: 'string', required: true },
      scopeId: { type: 'string', required: true },
      name: { type: 'string', required: true }
    });

    const rename = vi.spyOn(ScopeManager.prototype, 'renameScope').mockResolvedValue({
      id: 'scope-1',
      kind: BotProfileKind.GROUP_BUNDLE,
      previousName: 'Old scope',
      name: 'New scope'
    });
    const db = {
      ...runtimeBindingDb(),
      waIdentity: {
        upsert: vi.fn(async () => ({ id: 'operator-console-actor' }))
      },
      auditLog: {
        create: vi.fn(async () => ({}))
      }
    };
    const operations = new OperatorConsoleOperationsService(db as never, appConfig({
      WHATSAPP_ACCOUNT_ID: 'docker-local'
    }), process.cwd(), { identityAddresses: operatorConsoleIdentityAddresses() });

    await expect(operations.executeOperatorConsoleAction('scope.rename', {
      scopeId: 'scope-1',
      name: 'New scope',
      runtimeBindingId: 'docker-local',
      unexpected: true
    })).rejects.toThrow();

    await expect(operations.executeOperatorConsoleAction('scope.rename', {
      scopeId: 'scope-1',
      name: 'New scope',
      runtimeBindingId: 'docker-local'
    })).resolves.toMatchObject({
      ok: true,
      actionId: 'scope.rename',
      result: {
        id: 'scope-1',
        previousName: 'Old scope',
        name: 'New scope'
      }
    });
    expect(rename).toHaveBeenCalledWith('scope-1', 'New scope');
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: 'operator_console.action',
        targetJson: { actionId: 'scope.rename' }
      })
    }));
  });

  it('exposes the actionable overview without restoring removed developer workflows or legacy overview routes', () => {
    const app = operatorClientSource();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');

    expect(app).toContain('function OverviewPage');
    expect(app).toContain('overview: (props) => <OverviewPage');
    expect(app).toContain('/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}');
    expect(app).toContain("runtime.running ? 'restart' : 'start'");
    expect(modules).toContain("id: 'operator-overview'");
    expect(modules).toContain("path: '/operator-console/overview'");
    expect(modules).toContain("renderer: 'overview'");
    expect(app).toContain('function QuickActions');
    expect(app).toContain('function WorkbenchPage');
    expect(modules).not.toContain("title: 'Command Parity'");
    expect(modules).not.toContain("valuePath: 'controls'");
    expect(modules).not.toContain("path: '/runtime/policy'");
    expect(app).not.toContain('auditOps:');
    expect(app).not.toContain('audit:');
    expect(app).not.toContain('outbox:');
    expect(app).not.toContain('function ObservabilityPage');
    expect(app).not.toContain("runOperatorAction('outbox.show'");
    expect(app).not.toContain("runOperatorAction('outbox.retry'");
    expect(app).toContain('/api/v1/operator-console/actions/');
    expect(app).not.toContain('Action Runner');
    expect(app).toContain('SchemaValueInput');
    expect(app).not.toContain('JSON body');
    expect(modules).not.toContain('operator-console-settings');
    expect(modules).toContain('platform-language');
    expect(modules).not.toContain('platform-remote-access');
    expect(modules).not.toContain('secret-resolution');
    expect(modules).not.toContain("id: 'overview'");
    expect(modules).not.toContain("id: 'developer-actions'");
    expect(modules).not.toContain("id: 'advanced-catalog'");
    expect(modules).not.toContain("id: 'audit-ops'");
    expect(modules).not.toContain('app-bootstrap');
    expect(modules).not.toContain('database-settings');
    expect(app).not.toContain("page === 'platform-settings'");
    expect(app).not.toContain("page === 'language'");
    expect(app).not.toContain('DeveloperToolsPage');
    expect(app).not.toContain('HomePage');
    expect(app).not.toContain('ResourceList rows={data.controls}');
    expect(app).not.toContain('refreshContactsButton');
    expect(app).not.toContain('account.refreshContacts');
  });

  it('declares the notification center through operator-console metadata and shared renderers', () => {
    const app = operatorClientSource();
    const css = operatorClientStyles();
    const modules = readFileSync(path.resolve('src/platform/operatorConsole/defaultModules.ts'), 'utf8');
    const types = readFileSync(path.resolve('src/platform/operatorConsole/types.ts'), 'utf8');
    const schema = readFileSync(path.resolve('prisma/schema.prisma'), 'utf8');

    expect(modules).toContain("id: 'operator-notifications'");
    expect(modules).toContain("path: '/operator-console/notifications'");
    expect(modules).toContain("apiPath: '/api/v1/operator-console/notifications'");
    expect(modules).toContain("renderer: 'notifications'");
    expect(modules).toContain('/api/v1/operator-console/notifications/summary');
    expect(modules).toContain('/api/v1/operator-console/notifications/read-all');
    expect(types).toContain("export interface OperatorConsoleNotification");
    expect(types).toContain("| 'notifications'");
    expect(schema).toContain('model OperatorConsoleNotification');
    expect(app).toContain('function NotificationCenterPage');
    expect(app).toContain('notifications: (props) => <NotificationCenterPage');
    expect(app).toContain('<NotificationBell pages={props.pages} isMobile={isMobile} />');
    expect(app).toContain('function OperatorConsoleActions');
    expect(app).toContain('<Segmented');
    expect(app).toContain('attention-source-actions');
    expect(app).not.toContain('Notification JSON');
    expect(css).toContain('.notification-list');
    expect(css).toContain('.notification-popover');
    expect(css).toContain('.notification-filter-bar');
  });

  it('serves notification center routes through the injected notification provider', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const summary = {
      generatedAt: '2026-07-25T00:00:00.000Z',
      active: 1,
      unread: 1,
      dismissed: 0,
      resolved: 0,
      critical: 0,
      warning: 1,
      info: 0
    };
    const notifications = {
      summary: vi.fn(async () => summary),
      list: vi.fn(async (input: unknown) => ({
        generatedAt: summary.generatedAt,
        notifications: [{
          id: 'notification-1',
          sourceKind: 'overview.incident',
          sourceId: 'runtime-stopped-runtime-1',
          severity: 'warning',
          domain: 'runtime',
          title: 'Bot runtime is stopped',
          detail: 'Runtime 1 is configured but not running.',
          primaryLabel: 'Runtime 1',
          referenceId: 'runtime-1',
          actions: [],
          metadata: {},
          occurredAt: summary.generatedAt,
          firstSeenAt: summary.generatedAt,
          lastSeenAt: summary.generatedAt,
          readAt: null,
          dismissedAt: null,
          resolvedAt: null
        }],
        nextCursor: null,
        summary
      })),
      updateNotification: vi.fn(async (id: string, input: unknown) => ({
        id,
        sourceKind: 'overview.incident',
        sourceId: 'runtime-stopped-runtime-1',
        severity: 'warning',
        domain: 'runtime',
        title: 'Bot runtime is stopped',
        detail: 'Runtime 1 is configured but not running.',
        primaryLabel: 'Runtime 1',
        referenceId: 'runtime-1',
        actions: [],
        metadata: {},
        occurredAt: summary.generatedAt,
        firstSeenAt: summary.generatedAt,
        lastSeenAt: summary.generatedAt,
        readAt: (input as { read?: boolean }).read ? summary.generatedAt : null,
        dismissedAt: null,
        resolvedAt: null
      })),
      markAllRead: vi.fn(async () => ({ ...summary, unread: 0 }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      notifications: notifications as never
    });
    const headers = await authenticatedHeaders(server);

    const summaryResponse = await server.inject({ method: 'GET', url: '/api/v1/operator-console/notifications/summary', headers });
    const listResponse = await server.inject({ method: 'GET', url: '/api/v1/operator-console/notifications?status=unread&q=runtime', headers });
    const updateResponse = await server.inject({
      method: 'PATCH',
      url: '/api/v1/operator-console/notifications/notification-1',
      headers,
      payload: { read: true }
    });
    const readAllResponse = await server.inject({ method: 'POST', url: '/api/v1/operator-console/notifications/read-all', headers });
    await server.close();

    expect(summaryResponse.statusCode).toBe(200);
    expect(summaryResponse.json()).toMatchObject({ unread: 1, warning: 1 });
    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toMatchObject({ notifications: [expect.objectContaining({ title: 'Bot runtime is stopped' })] });
    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({ id: 'notification-1', readAt: summary.generatedAt });
    expect(readAllResponse.statusCode).toBe(200);
    expect(readAllResponse.json()).toMatchObject({ unread: 0 });
    expect(notifications.list).toHaveBeenCalledWith(expect.objectContaining({ status: 'unread', q: 'runtime' }));
    expect(notifications.updateNotification).toHaveBeenCalledWith('notification-1', { read: true });
    expect(notifications.markAllRead).toHaveBeenCalledOnce();
  });

  it('auto-saves ordinary catalog controls without reloading the page', () => {
    const app = operatorClientSource();
    const controlsPage = readFileSync(
      path.resolve('src/platform/operatorConsole/client/src/pages/runtime/ControlsPage.tsx'),
      'utf8'
    );

    expect(app).toContain('function ControlField');
    expect(app).toContain('onCommit={(value) => void input.save(value)}');
    expect(app).toContain('props.onCommit(checked)');
    expect(app).toContain('function SchemaValueInput');
    expect(app).toContain('props.ui?.templateVariables?.length');
    expect(app).toContain("props.ui.templateDialect === 'conditional-presence-v1'");
    expect(app).toContain('props.ui.templateConditionVariables');
    expect(app).toContain('templateActivation={props.ui.templateActivation}');
    expect(app).toContain('emptyResult={props.ui.templateEmptyResult}');
    expect(app).toContain('BuilderTokenTemplateInput');
    expect(app).toContain("supportedValuesOf('timeZone')");
    expect(app).toContain("schema.format !== 'timezone'");
    expect(app).toContain('showSearch={options.length > 8}');
    expect(app).toContain('window.confirm');
    expect(app).toContain('descriptor.dangerous');
    expect(app).toContain("...(confirmed ? { confirm: true } : {})");
    expect(app).not.toContain('window.location.reload');
    expect(app).toContain('const savedDraft = controlDraft(savedControl)');
    expect(app).toContain('baselineDraft.current = savedDraft');
    expect(app).toContain('setDraft(baselineDraft.current)');
    expect(app).not.toContain('const currentBaseline = controlDraft(props.control)');
    expect(controlsPage).toContain('onChanged={() => undefined}');
    expect(controlsPage).not.toContain('onChanged={state.reload}');
  });

  it('uses the React login route for entry auth without legacy login assets', () => {
    const app = operatorClientSource();

    expect(app).toContain('function LoginPage');
    expect(app).toContain('/api/v1/auth/login');
    expect(app).toContain('/api/v1/auth/logout');
    expect(app).toContain("autoSignIn('/api')");
    expect(app).toContain('window.location.replace(loginUrl(prefix, locale))');
    expect(app).toContain("new URLSearchParams(window.location.search).get('signedOut') === '1'");
    expect(app).toContain("api<{ logoutUrl: string }>('/api/v1/auth/logout/workspace'");
    expect(app).toContain('window.location.assign(logoutUrl)');
    expect(app).toContain('Checking access…');
    expect(app).toContain('x-topomare-csrf');
    expect(app).not.toContain("'/api/v1/auth/session'");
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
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
      auth: testOperatorConsoleAuth(config),
      registry,
      accountRuntimes: { launcherState: vi.fn() } as never,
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

  it('requires exact confirmation for the plugin removal-abandon endpoint', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const operations = {
      abandonPluginRemovalConsumer: vi.fn(async (input: unknown) => ({ kind: 'updated', input })),
      abandonPluginRemovalConsumers: vi.fn(async (input: unknown) => ({ kind: 'updated', input }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });
    const headers = await authenticatedHeaders(server);
    const input = {
      pluginId: 'vendor.removing',
      consumerKey: 'account-runtime:binding-a',
      processInstanceId: 'process-old'
    };

    const previewOnly = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/removal/abandon',
      headers,
      payload: input
    });
    const confirmed = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/removal/abandon',
      headers,
      payload: { ...input, confirmation: 'CONFIRM' }
    });
    const batchInput = {
      pluginId: 'vendor.removing',
      consumers: [
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-old' },
        { consumerKey: 'account-runtime:binding-a', processInstanceId: 'process-older' }
      ]
    };
    const batchPreviewOnly = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/removal/abandon-batch',
      headers,
      payload: batchInput
    });
    const batchConfirmed = await server.inject({
      method: 'POST',
      url: '/api/v1/plugins/removal/abandon-batch',
      headers,
      payload: { ...batchInput, confirmation: 'CONFIRM' }
    });
    await server.close();

    expect(previewOnly.statusCode).toBe(400);
    expect(confirmed.statusCode).toBe(200);
    expect(operations.abandonPluginRemovalConsumer).toHaveBeenCalledOnce();
    expect(operations.abandonPluginRemovalConsumer).toHaveBeenCalledWith(input);
    expect(batchPreviewOnly.statusCode).toBe(400);
    expect(batchConfirmed.statusCode).toBe(200);
    expect(operations.abandonPluginRemovalConsumers).toHaveBeenCalledOnce();
    expect(operations.abandonPluginRemovalConsumers).toHaveBeenCalledWith(batchInput);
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
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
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
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });
    const headers = await authenticatedHeaders(server);

    await server.inject({
      method: 'PATCH',
      url: '/api/v1/groups/123%40g.us/enrollment',
      headers,
      payload: { action: 'ignore', runtimeBindingId: 'binding-1' }
    });
    expect((await server.inject({
      method: 'PATCH',
      url: '/api/v1/groups/123%40g.us/management-mode',
      headers,
      payload: { mode: 'MANAGE', runtimeBindingId: 'binding-1' }
    })).statusCode).toBe(404);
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
      action: 'ignore',
      runtimeBindingId: 'binding-1'
    });
    expect(operations.updateGroupManagementMode).not.toHaveBeenCalled();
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

  it('routes ordinary and community-child group creation through separate API endpoints', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({ repoRoot, env: consoleEnv() });
    const operations = {
      createWhatsappGroup: vi.fn(async (body: unknown) => ({ ok: true, body })),
      createWhatsappCommunityChildGroup: vi.fn(async (body: unknown) => ({ ok: true, body }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: operations as never
    });
    const headers = await authenticatedHeaders(server);

    const ordinary = await server.inject({
      method: 'POST',
      url: '/api/v1/groups',
      headers,
      payload: {
        runtimeBindingId: 'binding-1',
        title: 'Ordinary',
        participantWids: ['member@c.us']
      }
    });
    const child = await server.inject({
      method: 'POST',
      url: '/api/v1/communities/community%40g.us/groups',
      headers,
      payload: {
        runtimeBindingId: 'binding-1',
        title: 'Child',
        creatorParticipantIdentityId: 'identity:creator',
        participantWids: ['attendee@c.us']
      }
    });
    await server.close();

    expect(ordinary.statusCode).toBe(200);
    expect(child.statusCode).toBe(200);
    expect(operations.createWhatsappGroup).toHaveBeenCalledWith({
      runtimeBindingId: 'binding-1',
      title: 'Ordinary',
      participantWids: ['member@c.us']
    });
    expect(operations.createWhatsappCommunityChildGroup).toHaveBeenCalledWith({
      chatId: 'community@g.us',
      body: {
        runtimeBindingId: 'binding-1',
        title: 'Child',
        creatorParticipantIdentityId: 'identity:creator',
        participantWids: ['attendee@c.us']
      }
    });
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
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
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

  it('routes number-only onboarding to the primary device, and answers 404 without one', async () => {
    const config = loadOperatorConsoleConfig({ repoRoot: makeTempDir(), env: consoleEnv() });
    const id = '00000000-0000-4000-8000-0000000000aa';
    const onboarding = {
      latest: vi.fn(() => ({ id, state: 'linking' })),
      start: vi.fn(async (body: unknown) => ({ id, state: 'checking', body })),
      get: vi.fn((onboardingId: string) => {
        if (onboardingId !== id) throw Object.assign(new Error('Unknown onboarding.'), { statusCode: 404 });
        return { id, state: 'linking' };
      }),
      submitCode: vi.fn(async (_onboardingId: string, body: unknown) => ({ id, state: 'registering', body })),
      submitPin: vi.fn(async () => {
        throw Object.assign(new Error('No PIN is needed now.'), { statusCode: 409 });
      }),
      cancel: vi.fn(async () => ({ id, state: 'canceled' }))
    };
    const serverWith = (primaryDeviceOnboarding: unknown) => createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: { launcherState: vi.fn() } as never,
      operations: {} as never,
      whatsappLinks: {} as never,
      primaryDeviceOnboarding: primaryDeviceOnboarding as never
    });
    const server = serverWith(onboarding);
    const headers = await authenticatedHeaders(server);
    const base = '/api/v1/primary-device/onboarding';
    const [info, started, read, unknown, badId, code, pin, cancel, unauthenticated] = await Promise.all([
      server.inject({ method: 'GET', url: base, headers }),
      server.inject({ method: 'POST', url: base, headers, payload: { phoneNumber: '+351 910 000 002', displayName: 'New bot' } }),
      server.inject({ method: 'GET', url: `${base}/${id}`, headers }),
      server.inject({ method: 'GET', url: `${base}/00000000-0000-4000-8000-0000000000bb`, headers }),
      server.inject({ method: 'GET', url: `${base}/not-an-id`, headers }),
      server.inject({ method: 'POST', url: `${base}/${id}/code`, headers, payload: { code: '123456' } }),
      server.inject({ method: 'POST', url: `${base}/${id}/pin`, headers, payload: { pin: '123456' } }),
      server.inject({ method: 'POST', url: `${base}/${id}/cancel`, headers, payload: {} }),
      server.inject({ method: 'GET', url: base, headers: { host: 'wabp.topomare.de' } })
    ]);
    await server.close();

    expect(info.json()).toEqual({ available: true, onboarding: { id, state: 'linking' } });
    expect(started.statusCode).toBe(200);
    expect(onboarding.start).toHaveBeenCalledWith({ phoneNumber: '+351 910 000 002', displayName: 'New bot' });
    expect(read.json()).toMatchObject({ state: 'linking' });
    expect(unknown.statusCode).toBe(404);
    expect(badId.statusCode).toBe(400);
    expect(onboarding.submitCode).toHaveBeenCalledWith(id, { code: '123456' });
    expect(code.statusCode).toBe(200);
    expect(pin.statusCode).toBe(409);
    expect(pin.json()).toMatchObject({ error: 'No PIN is needed now.' });
    expect(cancel.json()).toMatchObject({ state: 'canceled' });
    expect(unauthenticated.statusCode).toBe(401);

    const without = serverWith(null);
    const [noInfo, noStart] = await Promise.all([
      without.inject({ method: 'GET', url: base, headers }),
      without.inject({ method: 'POST', url: base, headers, payload: { phoneNumber: '+351 910 000 002', displayName: 'New bot' } })
    ]);
    await without.close();
    expect(noInfo.json()).toEqual({ available: false, onboarding: null });
    expect(noStart.statusCode).toBe(404);
  });

  it('logs out account providers before deleting WhatsApp account records', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const providerLogout = { sessionIds: ['session-a'], attempted: [{ sessionId: 'session-a', providerId: 'whatsmeow' }], skipped: [], failed: [] };
    const whatsappLinks = {
      unlinkAccountProvidersForDeletion: vi.fn(async () => providerLogout)
    };
    const accountRuntimes = {
      launcherState: vi.fn(),
      checkAccountDeletion: vi.fn(async () => undefined),
      deleteWhatsAppAccount: vi.fn(async () => ({ whatsAppAccountId: 'account-a', deleted: true, deletedEnvFiles: [] }))
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: accountRuntimes as never,
      operations: {} as never,
      whatsappLinks: whatsappLinks as never
    });

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/whatsapp-accounts/account-a',
      headers: await authenticatedHeaders(server),
      payload: { confirm: true, stopRunningRuntime: true }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      whatsAppAccountId: 'account-a',
      deleted: true,
      providerLogout
    });
    expect(whatsappLinks.unlinkAccountProvidersForDeletion).toHaveBeenCalledWith('account-a', {
      confirm: true,
      stopRunningRuntime: true
    });
    expect(accountRuntimes.deleteWhatsAppAccount).toHaveBeenCalledWith('account-a', {
      confirm: true,
      stopRunningRuntime: true,
      whatsAppSessionIds: ['session-a']
    });
  });

  it('does not delete WhatsApp account records when provider logout fails', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const whatsappLinks = {
      unlinkAccountProvidersForDeletion: vi.fn(async () => ({
        sessionIds: ['session-a'],
        attempted: [{ sessionId: 'session-a', providerId: 'whatsmeow' }],
        skipped: [],
        failed: [{ sessionId: 'session-a', providerId: 'whatsmeow', error: 'Timed out waiting for logout.' }]
      }))
    };
    const accountRuntimes = {
      launcherState: vi.fn(),
      checkAccountDeletion: vi.fn(async () => undefined),
      deleteWhatsAppAccount: vi.fn()
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: accountRuntimes as never,
      operations: {} as never,
      whatsappLinks: whatsappLinks as never
    });

    const response = await server.inject({
      method: 'DELETE',
      url: '/api/v1/whatsapp-accounts/account-a',
      headers: await authenticatedHeaders(server),
      payload: { confirm: true }
    });
    await server.close();

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: expect.stringContaining('WhatsApp provider logout failed before account deletion')
    });
    expect(accountRuntimes.deleteWhatsAppAccount).not.toHaveBeenCalled();
  });

  it('routes bot lifecycle catalog actions through the instance service', async () => {
    const repoRoot = makeTempDir();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: consoleEnv()
    });
    const accountRuntimes = {
      launcherState: vi.fn(async () => ({
        selectedEnvFile: '.env',
        accountRuntimes: [{ envFile: '.env' }],
        launcher: {
          host: '127.0.0.1',
          port: 3100,
          publicOrigin: 'http://localhost:3100',
          remoteEnabled: true,
          requireAuth: true,
          lifecycleActionsAvailable: true,
          logs: ''
        }
      })),
      restartBot: vi.fn(async () => undefined),
      stopBot: vi.fn(async () => undefined),
      deleteRuntime: vi.fn(async (envFile: string) => ({ envFile, whatsAppAccountId: 'bot-a', deleted: true })),
      runtimeState: vi.fn(async (envFile: string) => ({
        envFile,
        bot: { running: false, managed: false }
      }))
    };
    const operations = {
      executeOperatorConsoleAction: vi.fn()
    };
    const server = createOperatorConsoleServer({
      config,
      auth: testOperatorConsoleAuth(config),
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: accountRuntimes as never,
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
      url: '/api/v1/runtimes/.env.bot-a/restart',
      headers: await authenticatedHeaders(server),
      payload: {}
    });
    const deleteResponse = await server.inject({
      method: 'DELETE',
      url: '/api/v1/runtimes/.env.bot-a',
      headers: await authenticatedHeaders(server),
      payload: { stopRunningRuntime: true }
    });
    const assignResponse = await server.inject({
      method: 'PATCH',
      url: '/api/v1/runtimes/.env.bot-a/account',
      headers: await authenticatedHeaders(server),
      payload: { whatsAppSessionId: 'account-b', whatsAppSessionDisplayName: 'Support WA' }
    });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      envFile: '.env.bot-a',
      bot: { running: false }
    });
    expect(accountRuntimes.stopBot).toHaveBeenCalledWith('.env.bot-a');
    expect(accountRuntimes.runtimeState).toHaveBeenCalledWith('.env.bot-a');
    expect(restartResponse.statusCode).toBe(200);
    expect(accountRuntimes.restartBot).toHaveBeenCalledWith('.env.bot-a');
    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ envFile: '.env.bot-a', whatsAppAccountId: 'bot-a', deleted: true });
    expect(accountRuntimes.deleteRuntime).toHaveBeenCalledWith('.env.bot-a', { stopRunningRuntime: true });
    expect(assignResponse.statusCode).toBe(404);
    expect(operations.executeOperatorConsoleAction).not.toHaveBeenCalled();
  });

  it('reports command-to-console parity status', async () => {
    const db = runtimeBindingDb();
    const inventory = await new OperatorConsoleOperationsService(db as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }) as never).commandInventory({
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
    expect([...byCommand.keys()].filter((command) => command.startsWith('/gm ')).sort()).toEqual([
      '/gm health', '/gm ignore', '/gm ignored', '/gm leave', '/gm restore', '/gm status', '/gm unignore'
    ]);
    expect(byCommand.get('/ops outbox-retry')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['outbox.retry']
    });
    expect(byCommand.get('/language install')).toMatchObject({
      operatorConsoleStatus: 'implemented',
      operatorConsoleActionIds: ['language.install']
    });
    expect(byCommand.get('/chatarchive')).toMatchObject({
      usage: '/chatarchive [--get [--<groupname>--] | --search [--<groupname>--] <query>]',
      invocation: 'either',
      conversation: 'group_ack_then_private'
    });
    expect(byCommand.has('/chatarchive search')).toBe(false);
    expect(byCommand.has('/archive export')).toBe(false);
    expect(byCommand.has('/history fetch')).toBe(false);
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
    const operations = new OperatorConsoleOperationsService({} as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }));

    await expect(operations.executeOperatorConsoleAction('group.newScope', { kind: 'TEAM', name: 'Ops' })).rejects.toMatchObject({
      statusCode: 409
    });

    const fetchMock = vi.fn(async (url: URL) => {
      const urlText = String(url);
      const payload = urlText.includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('docker-local', 'docker-local', 'docker-local')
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
          : urlText.includes('/internal/admin/actions/chatArchive.delete')
            ? {
                ok: true,
                actionId: 'chatArchive.delete',
                result: {
                  chatId: '120363427548927966@g.us',
                  deletedMessages: 4,
                  deletedMedia: 1,
                  deletedChat: true
                }
              }
          : urlText.includes('/internal/admin/actions/whatsapp.account.displayName.set')
            ? {
                ok: true,
                actionId: 'whatsapp.account.displayName.set',
                result: { updated: true, displayName: 'Bot Platform' }
              }
          : urlText.includes('/internal/admin/actions/official.address-book-sync.backfill')
            ? {
                ok: true,
                actionId: 'official.address-book-sync.backfill',
                result: { dryRun: false, saveRequests: 2, wouldSave: 0 }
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: () => ({
        whatsAppSessionId: 'docker-local',
        runtimeBindingId: 'docker-local',
        whatsAppAccountId: 'docker-local',
        appBaseUrl: 'http://localhost:3000',
        token: 'bridge-token'
      })
    });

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
    await expect(runtimeOperations.executeOperatorConsoleAction('official.address-book-sync.backfill', {
      scopeId: 'scope-1',
      runtimeBindingId: 'docker-local',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { dryRun: false, saveRequests: 2 }
    });
    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.account.displayName.set', {
      displayName: 'Bot Platform',
      runtimeBindingId: 'docker-local'
    })).rejects.toMatchObject({
      statusCode: 409
    });
    await expect(runtimeOperations.executeOperatorConsoleAction('whatsapp.account.displayName.set', {
      displayName: 'Bot Platform',
      runtimeBindingId: 'docker-local',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { updated: true, displayName: 'Bot Platform' }
    });
    await expect(runtimeOperations.deleteChatArchive({
      chatId: '120363427548927966@g.us',
      runtimeBindingId: 'docker-local'
    })).resolves.toMatchObject({
      deletedMessages: 4,
      deletedMedia: 1,
      deletedChat: true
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
    expect(fetchMock).toHaveBeenNthCalledWith(8, new URL('http://localhost:3000/internal/admin/actions/official.address-book-sync.backfill'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        mode: 'unknown-members',
        dryRun: false,
        scopeId: 'scope-1'
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(10, new URL('http://localhost:3000/internal/admin/actions/whatsapp.account.displayName.set'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        displayName: 'Bot Platform'
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(12, new URL('http://localhost:3000/internal/admin/actions/chatArchive.delete'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        chatId: '120363427548927966@g.us'
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bridge-token'
      })
    }));
  });

  it('returns live group detail warning payloads when both runtime and cached status fail', async () => {
    const operations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env' }) as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }));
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
      whatsAppAccountId: 'docker-local',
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

  it('bounds the read-only live-detail bridge action at twelve seconds with HTTP 504', async () => {
    vi.useFakeTimers();
    let actionSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (url: URL, init?: RequestInit) => {
      if (String(url).includes('/internal/runtime/status')) {
        return new Response(JSON.stringify(runtimeBridgeStatusFixture(
          'docker-local',
          'docker-local',
          'docker-local'
        )), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      actionSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        actionSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const operations = new OperatorConsoleOperationsService({} as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      MEDIA_STORAGE_DIR: '/tmp/operator-console-test-media'
    } as never, process.cwd(), {
      operatorConsoleOwnerUserId: TEST_CONSOLE_OWNER_USER_ID,
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: () => ({
        whatsAppSessionId: 'docker-local',
        runtimeBindingId: 'docker-local',
        whatsAppAccountId: 'docker-local',
        appBaseUrl: 'http://localhost:3000',
        token: 'bridge-token'
      })
    });
    const internal = operations as unknown as {
      executeRuntimeBridgeAction(actionId: string, body: unknown, envFile?: string): Promise<unknown>;
    };

    try {
      const detail = internal.executeRuntimeBridgeAction(
        'group.liveDetail',
        { chatId: '120363427548927966@g.us' },
        '.env.docker-local'
      );
      const rejection = expect(detail).rejects.toMatchObject({
        name: 'RuntimeBridgeTimeoutError',
        kind: 'runtime_bridge_timeout',
        statusCode: 504,
        message: expect.stringContaining('timed out after 12000ms')
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(actionSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(11_999);
      expect(actionSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(actionSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting on a plugin console action before the gateway does and says it may still finish', async () => {
    vi.useFakeTimers();
    let actionSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: URL, init?: RequestInit) => {
      if (String(url).includes('/internal/runtime/status')) {
        return new Response(JSON.stringify(runtimeBridgeStatusFixture('docker-local', 'docker-local', 'docker-local')),
          { status: 200, headers: { 'content-type': 'application/json' } });
      }
      actionSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        actionSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }));
    const operations = new OperatorConsoleOperationsService({} as never, {
      WHATSAPP_SESSION_ID: 'docker-local', RUNTIME_BINDING_ID: 'docker-local', WHATSAPP_ACCOUNT_ID: 'docker-local',
      MEDIA_STORAGE_DIR: '/tmp/operator-console-test-media'
    } as never, process.cwd(), {
      operatorConsoleOwnerUserId: TEST_CONSOLE_OWNER_USER_ID,
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: () => ({ whatsAppSessionId: 'docker-local', runtimeBindingId: 'docker-local',
        whatsAppAccountId: 'docker-local', appBaseUrl: 'http://localhost:3000', token: 'bridge-token' })
    });
    const internal = operations as unknown as {
      executeRuntimeBridgeAction(actionId: string, body: unknown, envFile: string, options: Record<string, unknown>): Promise<unknown>;
    };

    try {
      const started = internal.executeRuntimeBridgeAction('official.onboarding.editMembers', { operation: 'startCatchUp' },
        '.env.docker-local', { timeoutMs: PLUGIN_CONSOLE_ACTION_WAIT_MS, stillRunningOnTimeout: true });
      const rejection = expect(started).rejects.toMatchObject({ statusCode: 504, message: PLUGIN_CONSOLE_ACTION_STILL_RUNNING });
      await vi.advanceTimersByTimeAsync(PLUGIN_CONSOLE_ACTION_WAIT_MS - 1);
      expect(actionSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(actionSignal?.aborted).toBe(true);
      // Shorter than the public gateway's 100 seconds, so the console's answer reaches the browser.
      expect(PLUGIN_CONSOLE_ACTION_WAIT_MS).toBeLessThan(100_000);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('passes the inactive group tree query flag to the selected binding manager', async () => {
    const operations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env' }) as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'docker-local' }));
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
      whatsAppAccountId: 'docker-local',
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
          },
          {
            chatId: 'unknown@c.us',
            _count: { _all: 1 },
            _min: { timestamp: new Date('2026-06-07T09:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-08T09:00:00.000Z') }
          },
          {
            chatId: 'member@lid',
            _count: { _all: 2 },
            _min: { timestamp: new Date('2026-06-07T10:00:00.000Z') },
            _max: { timestamp: new Date('2026-06-08T10:00:00.000Z') }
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
          { chatId: 'member@lid', context: 'PRIVATE', displayName: 'member@lid', lastMessageAt: null, groupId: null },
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
            chatProfiles: [{ botProfile: { id: 'scope-1', name: 'Scope One', kind: 'TEAM' } }]
          },
          {
            id: 'group-unscoped',
            chatId: 'unscoped@g.us',
            displayName: 'Unscoped Group',
            enrollmentStatus: 'ENROLLED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            chatProfiles: []
          },
          {
            id: 'group-discovered',
            chatId: 'discovered@g.us',
            displayName: 'Discovered Group',
            enrollmentStatus: 'DISCOVERED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            chatProfiles: []
          },
          {
            id: 'invalid-private-group',
            chatId: 'phantom@lid',
            displayName: 'phantom@lid',
            enrollmentStatus: 'DISCOVERED',
            managementMode: 'OBSERVE',
            communityMetadata: null,
            chatProfiles: []
          }
        ])
      },
      whatsAppAccountContact: {
        findMany: vi.fn(async () => [{ wid: 'alice@c.us', displayName: 'Alice Example' }])
      },
      waIdentity: {
        findMany: vi.fn(async () => [{
          id: 'identity:member@lid',
          displayName: 'Member Example',
          accessRecords: [{ plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER' }]
        }])
      }
    };
    const identityAddresses = new IdentityAddressTestDouble([
      { wid: 'alice@c.us' },
      { wid: 'member@lid' }
    ]);
    const operations = new OperatorConsoleOperationsService(db as never, {} as never, process.cwd(), {
      identityAddresses
    }) as unknown as {
      archiveHistoryCandidatesForRuntime(context: { runtimeBindingId: string }): Promise<Array<Record<string, unknown>>>;
    };

    await expect(operations.archiveHistoryCandidatesForRuntime({ runtimeBindingId: 'docker-local' })).resolves.toMatchObject([
      { chatId: 'scoped@g.us', category: 'scoped', scoped: true, chatDisplayName: 'Scoped Group', ledgerMessageCount: 10 },
      { chatId: 'discovered@g.us', category: 'unscoped-managed', scoped: false, chatDisplayName: 'Discovered Group', ledgerMessageCount: 0 },
      { chatId: 'unscoped@g.us', category: 'unscoped-managed', scoped: false, chatDisplayName: 'Unscoped Group', ledgerMessageCount: 5 },
      { chatId: 'archived-only@g.us', category: 'unmanaged-group', scoped: false, chatDisplayName: 'Archived Only', archivedMessageCount: 3 },
      { chatId: 'unmanaged@g.us', category: 'unmanaged-group', scoped: false, chatDisplayName: 'unmanaged@g.us', ledgerMessageCount: 2 },
      { chatId: 'alice@c.us', category: 'private', knownType: 'bot_contact', scoped: false, chatDisplayName: 'Alice Example', ledgerMessageCount: 1 },
      { chatId: 'member@lid', category: 'private', knownType: 'bot_group', scoped: false, chatDisplayName: 'Member Example', ledgerMessageCount: 2 }
    ]);
    const rows = await operations.archiveHistoryCandidatesForRuntime({ runtimeBindingId: 'docker-local' });
    expect(rows.map((row) => row.chatId)).not.toContain('unknown@c.us');
    expect(rows.map((row) => row.chatId)).not.toContain('phantom@lid');
  });

  it('routes runtime actions to the selected account bridge', async () => {
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('account-a', 'binding-a', 'bot-a')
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
        whatsAppAccountId: 'bot-a',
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'bot-a',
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

  it('keeps ordinary group creation separate from authoritative community-child creation', async () => {
    const fetchMock = vi.fn(async (url: URL, _init?: RequestInit) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('account-a', 'binding-a', 'bot-a')
        : { ok: true, result: { chatId: 'child@g.us' } }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const operations = new OperatorConsoleOperationsService(runtimeBindingDb({
      runtimeBindingId: 'binding-a',
      whatsAppSessionId: 'account-a',
      whatsAppAccountId: 'bot-a',
      envFile: '.env.bot-a'
    }) as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      runtimeBridgeTarget: () => ({
        envFile: '.env.bot-a',
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(operations.createWhatsappGroup({
      runtimeBindingId: 'binding-a',
      title: 'Ordinary group',
      participantWids: ['member@c.us', 'member@c.us'],
      scopeId: 'scope-1',
      autoSendInviteV4: true
    })).resolves.toBeDefined();
    await expect(operations.createWhatsappGroup({
      runtimeBindingId: 'binding-a',
      title: 'Legacy child route',
      parentCommunityChatId: 'community@g.us',
      participantWids: []
    })).rejects.toThrow();
    await expect(operations.createWhatsappCommunityChildGroup({
      chatId: 'community@g.us',
      body: {
        runtimeBindingId: 'binding-a',
        title: 'Authoritative child',
        creatorParticipantIdentityId: 'identity:creator',
        participantWids: ['attendee@c.us', 'attendee@c.us'],
        scopeId: 'scope-1'
      }
    })).resolves.toBeDefined();
    await expect(operations.createWhatsappCommunityChildGroup({
      chatId: 'community@g.us',
      body: {
        runtimeBindingId: 'binding-a',
        title: 'Missing creator'
      }
    })).rejects.toThrow();

    const actionCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/internal/admin/actions/'));
    expect(actionCalls).toHaveLength(2);
    expect(String(actionCalls[0]?.[0])).toContain('/internal/admin/actions/group.create');
    expect(JSON.parse(String((actionCalls[0]?.[1] as RequestInit | undefined)?.body))).toEqual({
      title: 'Ordinary group',
      participantWids: ['member@c.us'],
      scopeId: 'scope-1',
      autoSendInviteV4: true
    });
    expect(String(actionCalls[1]?.[0])).toContain('/internal/admin/actions/community.child.create');
    expect(JSON.parse(String((actionCalls[1]?.[1] as RequestInit | undefined)?.body))).toEqual({
      title: 'Authoritative child',
      creatorParticipantIdentityId: 'identity:creator',
      participantWids: ['attendee@c.us'],
      parentCommunityChatId: 'community@g.us',
      scopeId: 'scope-1'
    });
  });

  it('terminates official events through the selected account bridge', async () => {
    installEventsConsoleFixture();
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('account-a', 'binding-a', 'bot-a')
        : {
            ok: true,
            actionId: 'official.community-events.terminate',
            result: {
              status: 'cancelled',
              cancelledAt: '2026-07-12T12:00:00.000Z'
            }
          }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      ...runtimeBindingDb({
        runtimeBindingId: 'binding-a',
        whatsAppSessionId: 'account-a',
        whatsAppAccountId: 'bot-a',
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      PLUGIN_DATABASE_DIR: makeTempDir(),
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(pluginCall(runtimeOperations, 'official.community-events', 'terminateOfficialEvent', {
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'binding-a',
      confirm: true,
      reason: 'operator requested termination'
    })).resolves.toMatchObject({
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'binding-a',
      status: 'cancelled'
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, new URL('http://host.docker.internal:3210/internal/admin/actions/official.community-events.terminate'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        scopeId: 'scope-1',
        eventId: 'evt-1',
        actorWid: `topomare-${TEST_CONSOLE_OWNER_USER_ID}@system`,
        actorLabel: 'Operator Console',
        reason: 'operator requested termination',
        calendarDisposition: 'hidden',
        deleteAnnouncementMessages: true
      }),
      headers: expect.objectContaining({
        'x-wa-bot-admin-token': 'bot-a-token'
      })
    }));
  });

  it('replays and audits an initial event calendar hint through a ready selected account bridge', async () => {
    installEventsConsoleFixture();
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('account-a', 'binding-a', 'bot-a')
        : {
            ok: true,
            actionId: 'official.community-events.calendarHintReplay',
            result: {
              status: 'already_sent',
              scopeId: 'scope-1',
              eventId: 'evt-1',
              trigger: 'poll_published',
              deliveryKey: 'initial',
              profileId: 'climbing',
              announcementGroupWid: 'announce@g.us'
            }
          }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      ...runtimeBindingDb({
        runtimeBindingId: 'binding-a',
        whatsAppSessionId: 'account-a',
        whatsAppAccountId: 'bot-a',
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      PLUGIN_DATABASE_DIR: makeTempDir(),
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(pluginCall(runtimeOperations, 'official.community-events', 'replayOfficialEventCalendarHint', {
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'binding-a'
    })).resolves.toMatchObject({
      ok: true,
      scopeId: 'scope-1',
      eventId: 'evt-1',
      runtimeBindingId: 'binding-a',
      status: 'already_sent',
      deliveryKey: 'initial'
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      new URL('http://host.docker.internal:3210/internal/admin/actions/official.community-events.calendarHintReplay'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ scopeId: 'scope-1', eventId: 'evt-1' }),
        headers: expect.objectContaining({
          'x-wa-bot-admin-token': 'bot-a-token'
        })
      })
    );
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: 'operator_console.action',
        targetJson: expect.objectContaining({
          actionId: 'official.community-events.event.calendar_hint_replayed',
          eventId: 'evt-1',
          resultStatus: 'already_sent',
          deliveryKey: 'initial'
        })
      })
    }));
  });

  it('sends and audits the exact event ID when completing an adopted event lifecycle', async () => {
    installEventsConsoleFixture();
    const fetchMock = vi.fn(async (url: URL, _init?: RequestInit) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture('account-a', 'binding-a', 'bot-a')
        : {
            ok: true,
            actionId: 'official.community-events.adopt',
            result: {
              status: 'adopted',
              reconciled: true,
              event: { id: 'evt-incomplete-adoption' }
            }
          }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = {
      ...runtimeBindingDb({
        runtimeBindingId: 'binding-a',
        whatsAppSessionId: 'account-a',
        whatsAppAccountId: 'bot-a',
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      PLUGIN_DATABASE_DIR: makeTempDir(),
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'default-token'
    } as never, process.cwd(), {
      identityAddresses: operatorConsoleIdentityAddresses(),
      runtimeBridgeTarget: (envFile) => ({
        envFile,
        whatsAppSessionId: 'account-a',
        runtimeBindingId: 'binding-a',
        whatsAppAccountId: 'bot-a',
        appBaseUrl: 'http://host.docker.internal:3210',
        token: 'bot-a-token'
      })
    });

    await expect(pluginCall(runtimeOperations, 'official.community-events', 'adoptOfficialEvent', {
      eventId: 'evt-incomplete-adoption',
      scopeId: 'scope-1',
      mode: 'group',
      profileId: 'climbing',
      subgroupChatId: 'event-group@g.us',
      runtimeBindingId: 'binding-a'
    })).resolves.toMatchObject({
      status: 'adopted',
      reconciled: true,
      event: { id: 'evt-incomplete-adoption' }
    });

    const actionInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(actionInit?.body))).toEqual({
      eventId: 'evt-incomplete-adoption',
      scopeId: 'scope-1',
      mode: 'group',
      profileId: 'climbing',
      answers: {},
      subgroupChatId: 'event-group@g.us',
      actorIdentityId: 'operator-console-actor'
    });
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        targetJson: {
          actionId: 'official.community-events.adopted',
          eventId: 'evt-incomplete-adoption'
        },
        metadataJson: expect.objectContaining({
          inputKeys: expect.arrayContaining(['eventId'])
        })
      })
    }));
  });

  it('rejects retired runtime WhatsApp linking actions from the operator-console action surface', async () => {
    const runtimeOperations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env.docker-local' }) as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      WHATSAPP_ACCOUNT_ID: 'docker-local',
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
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never, process.cwd(), {
      runtimeBridgeTarget: () => ({
        whatsAppSessionId: 'docker-local',
        runtimeBindingId: 'docker-local',
        whatsAppAccountId: 'docker-local',
        appBaseUrl: 'http://localhost:3000',
        token: 'bridge-token'
      })
    });

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' }))
      .rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('Start or restart the selected account')
      });
    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' }))
      .rejects.toMatchObject({
        message: expect.stringContaining('http://localhost:3000')
      });
  });

  it('does not fall back to the global AppConfig runtime bridge target', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const runtimeOperations = new OperatorConsoleOperationsService(runtimeBindingDb({ envFile: '.env.docker-local' }) as never, {
      WHATSAPP_SESSION_ID: 'docker-local',
      RUNTIME_BINDING_ID: 'docker-local',
      WHATSAPP_ACCOUNT_ID: 'docker-local',
      APP_BASE_URL: 'http://localhost:3000',
      BOT_INTERNAL_ADMIN_TOKEN: 'bridge-token'
    } as never);

    await expect(runtimeOperations.executeOperatorConsoleAction('group.discover', { runtimeBindingId: 'docker-local' }))
      .rejects.toMatchObject({
        statusCode: 503,
        message: 'The selected account runtime bridge resolver is unavailable.'
      });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function runtimeBridgeStatusFixture(
  whatsAppSessionId: string,
  runtimeBindingId: string,
  whatsAppAccountId: string
): Record<string, unknown> {
  return {
    ok: true,
    runtime: 'hybrid',
    transport: {
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [{
        providerId: 'whatsmeow',
        role: 'primary',
        ready: true,
        connected: true,
        state: 'ready'
      }]
    },
    whatsAppSessionId,
    runtimeBindingId,
    whatsAppAccountId,
    whatsappEnabled: true,
    whatsappReady: true,
    state: 'ready'
  };
}

function consoleEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    OPERATOR_CONSOLE_HOST: '127.0.0.1',
    TOPOMARE_OPERATOR_CONSOLE_ORIGIN: TEST_CONSOLE_CANONICAL_ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN: TEST_CONSOLE_TAILSCALE_ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: TEST_CONSOLE_OWNER_USER_ID,
    TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL,
    ...overrides
  } as NodeJS.ProcessEnv;
}

function testOperatorConsoleAuth(
  config: ReturnType<typeof loadOperatorConsoleConfig>,
  fetchImpl: typeof fetch = sessionProjectionFetch(config)
): OperatorConsoleAuth {
  return new OperatorConsoleAuth(config, fetchImpl);
}

function sessionProjectionFetch(config: ReturnType<typeof loadOperatorConsoleConfig>): typeof fetch {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const host = headers.get('host') ?? '';
    const origin = config.allowedOrigins.find((candidate) => new URL(candidate).host === host);
    return new Response(JSON.stringify({
      schemaVersion: 1,
      applicationKey: 'operator-console',
      origin,
      topomareUserId: config.ownerTopomareUserId,
      authorizationKind: 'owner',
      accountStatus: 'ACTIVE',
      permissions: { launch: true, full: true }
    }), {
      status: origin ? 200 : 401,
      headers: {
        'cache-control': 'no-store',
        'content-type': 'application/json'
      }
    });
  }) as typeof fetch;
}

function authenticatedRequestHeaders(origin = TEST_CONSOLE_CANONICAL_ORIGIN): Record<string, string> {
  return {
    host: new URL(origin).host,
    origin,
    cookie: `__Host-topomare-session=${TEST_TOPOMARE_SESSION}; __Host-topomare-csrf=${TEST_TOPOMARE_CSRF}`,
    'x-topomare-csrf': TEST_TOPOMARE_CSRF
  };
}

async function authenticatedHeaders(
  _server: ReturnType<typeof createOperatorConsoleServer>
): Promise<Record<string, string>> {
  return authenticatedRequestHeaders();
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

function whatsAppAccountsPageSource(): string {
  return ['pages/sessions/WhatsAppAccountsPage.tsx', 'pages/sessions/accountModel.ts', 'app/AccountContext.tsx', 'layout/AccountsRail.tsx']
    .map(file => readFileSync(path.resolve('src/platform/operatorConsole/client/src', file), 'utf8')).join('\n');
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
    'JobRecord',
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
        whatsAppAccountId: where.id,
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
  whatsAppAccountId?: string | undefined;
  envFile?: string | null | undefined;
} = {}) {
  const runtimeBindingId = input.runtimeBindingId ?? 'docker-local';
  return {
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === runtimeBindingId
        ? {
            id: runtimeBindingId,
            whatsAppSessionId: input.whatsAppSessionId ?? runtimeBindingId,
            whatsAppAccountId: input.whatsAppAccountId ?? runtimeBindingId,
            envFile: input.envFile === undefined ? `.env.${runtimeBindingId}` : input.envFile
          }
        : null)
    }
  };
}

async function legacyOperatorCalendarOwnershipHarness(eventIds: string[]): Promise<{
  operations: OperatorConsoleOperationsService;
  repoRoot: string;
}> {
  const repoRoot = makeTempDir();
  const preOwnershipPackageDir = makeTempDir();
  const sourceMigrationsDir = path.resolve(
    '.cache/official-plugin-tests/community-events/migrations/events'
  );
  const preOwnershipMigrationsDir = path.join(
    preOwnershipPackageDir,
    'migrations',
    'events'
  );
  mkdirSync(preOwnershipMigrationsDir, { recursive: true });
  for (const name of readdirSync(sourceMigrationsDir)
    .filter((candidate) => candidate.endsWith('.sql') && candidate < '028_')) {
    copyFileSync(
      path.join(sourceMigrationsDir, name),
      path.join(preOwnershipMigrationsDir, name)
    );
  }

  const migrationOptions = {
    rootDir: repoRoot,
    whatsAppAccountId: 'account-1',
    pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases
  };
  await migratePluginDatabases({
    ...migrationOptions,
    packageDir: preOwnershipPackageDir
  });
  const legacyRegistry = createPluginDatabaseRegistry(migrationOptions);
  try {
    const db = eventsDatabase(legacyRegistry);
    for (const eventId of eventIds) {
      insertLegacyOperatorCalendarEvent(db, eventId);
    }
  } finally {
    legacyRegistry.closeAll();
  }
  await migratePluginDatabases({
    ...migrationOptions,
    packageDir: path.resolve('.cache/official-plugin-tests/community-events/src')
  });

  const eventsConfig = parseEventsConfig({ enabled: true, timezone: 'UTC' });
  installEventsConsoleFixture({
    resolveConfig: vi.fn(async () => ({ config: eventsConfig }))
  });
  const db = {
    botProfile: { findFirst: vi.fn(async () => ({ id: 'scope-1' })) },
    runtimeBinding: {
      findUnique: vi.fn(async () => ({
        id: 'runtime-1',
        whatsAppSessionId: 'session-1',
        whatsAppAccountId: 'account-1',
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
        WHATSAPP_ACCOUNT_ID: 'operator-console',
        PLUGIN_DATABASE_DIR: repoRoot
      }),
      repoRoot,
      { identityAddresses: operatorConsoleIdentityAddresses() }
    );
  simulateCalendarRuntime(operations, repoRoot, eventsConfig);
  return { repoRoot, operations };
}

function simulateCalendarRuntime(
  operations: OperatorConsoleOperationsService,
  rootDir: string,
  config: ReturnType<typeof parseEventsConfig>
): void {
  const bridge = operations as unknown as {
    executeRuntimeBridgeActionForBinding(action: string, request: unknown, bindingId: string): Promise<unknown>;
  };
  vi.spyOn(bridge, 'executeRuntimeBridgeActionForBinding').mockImplementation(async (action, request, bindingId) => {
    expect(action).toBe('official.community-events.publishCalendar');
    expect(bindingId).toBe('runtime-1');
    const registry = createPluginDatabaseRegistry({
      rootDir, whatsAppAccountId: 'account-1', pluginId: EVENTS_PLUGIN_ID, declarations: eventsDatabases
    });
    try {
      return await publishEventCalendarFromOperator({
        context: {
          config: appConfig({ WHATSAPP_ACCOUNT_ID: 'account-1', PLUGIN_DATABASE_DIR: rootDir }),
          databases: registry,
          enabledFor: async () => true,
          configFor: async () => config
          // The pinned plugin declares its own runtime context type.
        } as never,
        request
      });
    } finally {
      registry.closeAll();
    }
  });
}

function insertLegacyOperatorCalendarEvent(
  db: ReturnType<typeof eventsDatabase>,
  eventId: string
): void {
  db.run(
    `INSERT INTO event_records (
      id, scope_id, profile_id, profile_revision, profile_label, origin,
      event_status, group_lifecycle_status, calendar_status,
      actor_identity_id, actor_wid, actor_label,
      response_classes_json, answers_json,
      starts_at, timezone, close_at, cleanup_at, group_title,
      calendar_duration_minutes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    eventId,
    'scope-1',
    'climbing',
    'profile-revision-test',
    'Climbing',
    'created',
    'active',
    'poll_open',
    'included',
    'identity-creator',
    'creator@c.us',
    'Creator',
    '[]',
    '{}',
    '2026-07-11T09:00:00.000Z',
    'UTC',
    '2026-07-10T23:30:00.000Z',
    '2026-07-12T09:00:00.000Z',
    `Event ${eventId}`,
    180,
    '2026-07-10T10:00:00.000Z',
    '2026-07-10T10:00:00.000Z'
  );
}

function readOperatorCalendarOwnershipEvent(repoRoot: string, eventId: string): StoredEventRecord | undefined {
  const registry = createPluginDatabaseRegistry({
    rootDir: repoRoot,
    whatsAppAccountId: 'account-1',
    pluginId: EVENTS_PLUGIN_ID,
    declarations: eventsDatabases
  });
  try {
    return getEvent(eventsDatabase(registry), eventId);
  } finally {
    registry.closeAll();
  }
}

function operatorCalendarEventFixture(overrides: Partial<NewStoredEventRecord> = {}): NewStoredEventRecord {
  return {
    id: 'evt-console-calendar',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'source@g.us',
    profileId: 'climbing',
    profileRevision: 'profile-revision-test',
    profileLabel: 'Climbing',
    origin: 'created',
    eventStatus: 'active',
    groupLifecycleStatus: 'poll_open',
    calendarStatus: 'included',
    calendarId: 'events',
    calendarOwnershipStatus: 'assigned',
    actorWid: 'alice@c.us',
    actorLabel: 'Alice',
    announcementGroupWid: 'announce@g.us',
    pollWaMsgId: 'poll-console-calendar',
    pollQuestion: 'Late calendar pull',
    pollOptions: [
      { id: 'going', label: "I'm going", responseClassId: 'event_group_member' }
    ],
    responseClasses: [
      { id: 'event_group_member', label: 'Event group member', includeInEventGroup: true, includeInAttendanceCount: true }
    ],
    answers: { place: 'Sintra', style: 'Bouldering', startDate: '2026-07-11', startTime: '09:30' },
    startsAt: '2026-07-11T08:30:00.000Z',
    startsAtUtc: '2026-07-11T08:30:00.000Z',
    timezone: 'Europe/Lisbon',
    localDate: '2026-07-11',
    localTime: '09:30',
    place: 'Sintra',
    closeAt: '2026-07-11T00:30:00.000Z',
    cleanupAt: '2026-07-13T08:30:00.000Z',
    groupTitle: 'Late calendar pull',
    calendarDurationMinutes: 180,
    calendarLocation: 'Sintra',
    calendarDescription: 'Inserted after the first subscription request.',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
    actorIdentityId: overrides.actorIdentityId ?? 'identity-alice'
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
        userWid: '351999000101@c.us'
      },
      {
        providerId: 'web' as const,
        role: 'feature' as const,
        ready: false,
        connected: false,
        state: 'idle' as const,
        message: 'web secondary provider is idle and starts on demand.'
      },
      {
        providerId: 'whatsapp-rust' as const,
        role: 'feature' as const,
        ready: false,
        connected: false,
        state: 'idle' as const,
        message: 'whatsapp-rust secondary provider is idle and starts on demand.'
      }
    ]
  };
}

function appConfig(input: {
  WHATSAPP_ACCOUNT_ID: string;
  PLUGIN_DATABASE_DIR?: string | undefined;
  PIWIGO_GALLERY_DEFAULT_BASE_URL?: string | undefined;
  piwigoCalendarPublicationSecret?: string | undefined;
}) {
  return {
    WHATSAPP_SESSION_ID: input.WHATSAPP_ACCOUNT_ID,
    RUNTIME_BINDING_ID: input.WHATSAPP_ACCOUNT_ID,
    WHATSAPP_ACCOUNT_ID: input.WHATSAPP_ACCOUNT_ID,
    PLUGIN_DATABASE_DIR: input.PLUGIN_DATABASE_DIR ?? makeTempDir(),
    PIWIGO_GALLERY_DEFAULT_BASE_URL: input.PIWIGO_GALLERY_DEFAULT_BASE_URL ?? '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: input.piwigoCalendarPublicationSecret ?? '',
    APP_BASE_URL: 'http://localhost:3000',
    BOT_INTERNAL_ADMIN_TOKEN: '',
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


function historyConsoleHarness(groups: Array<{ chatId: string; displayName: string }>): OperatorConsoleOperationsService {
  vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockResolvedValue({
    source: { plugin: sendGroupHistoryPlugin, packageDir: path.resolve('.cache/official-plugin-tests/send-group-history/src') },
    manager: { resolveConfig: async () => ({ config: parseSendGroupHistoryConfig({}) }), isEnabled: async () => true } as never
  });
  const operations = new OperatorConsoleOperationsService({
    ...runtimeBindingDb({ runtimeBindingId: 'runtime-1', whatsAppSessionId: 'session-1', whatsAppAccountId: 'account-1', envFile: null }),
    botProfile: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) =>
        ['scope-1', 'scope-child'].includes(where.id)
          ? { id: where.id, parentScopeId: where.id === 'scope-child' ? 'scope-1' : null } : null),
      findMany: vi.fn(async ({ where }: { where: { parentScopeId: { in: string[] } } }) =>
        where.parentScopeId.in.includes('scope-1') ? [{ id: 'scope-child' }] : [])
    },
    unitChat: { findMany: vi.fn(async () => groups.map(group => ({ chatId: group.chatId, unitId: 'history-unit' }))) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { chatProfiles?: unknown; chatId?: { in: string[] } } }) =>
      where.chatProfiles ? groups.map(group => ({ ...group, chatProfiles: [{ botProfileId: 'scope-1' }] })) :
        groups.filter(group => where.chatId?.in.includes(group.chatId))) }
  } as never, appConfig({ WHATSAPP_ACCOUNT_ID: 'account-1', PLUGIN_DATABASE_DIR: makeTempDir() }));
  vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true, connected: true, migrated: true });
  return operations;
}
