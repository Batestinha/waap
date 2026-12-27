import { PLUGIN_CORE_API_VERSION } from '../src/platform/pluginRuntime/coreApiVersion';
import { historicalListing } from '../src/platform/pluginRuntime/manager/historicalListing';
import { assistantManifest } from '../.cache/official-plugin-tests/legacy-assistant/manifest';
import { nlAssistantControls } from '../.cache/official-plugin-tests/legacy-assistant/controls';
import { piwigoGalleryManifest } from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import { plannerManifest, plannerPackage, plannerInstallation } from './fixtures/profileContract';
import { weatherManifest } from '../.cache/official-plugin-tests/weather/src/manifest';
import { EventEmitter } from 'node:events';
import { clearConsolePluginSourceCache } from '../src/platform/operatorConsole/consolePluginSource';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { ControlCatalogService } from '../src/platform/operatorConsole/controlCatalog';
import {
  MANAGED_ACCOUNT_RUNTIME_PORT_START,
  OperatorConsoleAccountRuntimeService
} from '../src/platform/operatorConsole/accountRuntimeService';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { bindingConfigDrift } from '../src/platform/config/bindingConfigDrift';
import { readEnvMap } from '../src/platform/operatorConsole/envFile';
import type { LifecycleBroker } from '../src/platform/operatorConsole/lifecycleBrokerClient';
import * as bridge from '../src/platform/operatorConsole/runtimeBridgeClient';
import { LEASE_KEY, TEMPORARY_RUNTIME_KEY } from '../src/platform/webCompatibility/runtime';
import { TARGET_KEY } from '../src/platform/webCompatibility/report';
import { TRAFFIC_PRESETS } from '../src/platform/operatorConsole/trafficPolicy';
import { officialPluginInstallation } from './officialPluginInstallationsFixture';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import * as pluginConfig from '../src/platform/pluginRuntime/manager/pluginConfig';
import * as pluginRegistry from '../src/platform/pluginRuntime/registry';

const tempDirs: string[] = [];
const originalBotEnvFile = process.env.BOT_ENV_FILE;
const SELECTED_RUNTIME = { runtimeBindingId: 'docker-local' };
const RELEASE_APPLICATION_IMAGE = `ghcr.io/batestinha/whatsapp-bot-platform@sha256:${'a'.repeat(64)}`;
const RELEASE_CONSOLE_IMAGE = `ghcr.io/batestinha/whatsapp-bot-platform-console@sha256:${'b'.repeat(64)}`;
const RELEASE_MANIFEST_SHA256 = `sha256:${'c'.repeat(64)}`;
const RELEASE_SOURCE_COMMIT = 'd'.repeat(40);
const DOCKER_COMMAND = process.platform === 'win32' ? 'docker.exe' : 'docker';
type SpawnProcess = NonNullable<ConstructorParameters<typeof OperatorConsoleAccountRuntimeService>[1]>['spawnProcess'];

// Loading verified official plugin packages makes some cases slow on loaded hosts (CI included):
// keep a per-file budget above vitest's 5 s default, and give the cases that cold-load a package
// (the first catalog read alone took ~13.5 s at load average 10) a larger one.
vi.setConfig({ testTimeout: 20_000 });
const PLUGIN_PACKAGE_LOAD_TIMEOUT_MS = 60_000;

describe('operator console container runtime catalog', () => {
  beforeEach(() => {
    // Runtime fixtures own their env files; the test runner's URLs must not override them.
    vi.stubEnv('DATABASE_URL', undefined);
    vi.stubEnv('REDIS_URL', undefined);
    vi.stubEnv('BOT_ENV_FILE', undefined);
  });
  afterEach(() => {
    // Verified plugin loads are cached per process (81b62f82f); each test verifies its own.
    clearConsolePluginSourceCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    if (originalBotEnvFile === undefined) {
      delete process.env.BOT_ENV_FILE;
    } else {
      process.env.BOT_ENV_FILE = originalBotEnvFile;
    }
  });

  it('keeps the standalone base Compose file free of deployment integrations', () => {
    const compose = readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');

    expect(compose).not.toMatch(/PIWIGO_|TOPOMARE_|topomare|piwigo/i);
    expect(compose).not.toContain('group_add:\n      - "${PIWIGO');
    expect(compose).not.toContain(':?PIWIGO');
  });

  it('grants the configured Piwigo secret group to non-root bot and worker services in production', () => {
    const compose = readFileSync(path.join(process.cwd(), 'docker-compose.production.yml'), 'utf8');
    const supplementalGroup = '- "${PIWIGO_WABP_CONFIG_GID:?PIWIGO_WABP_CONFIG_GID is required for Gallery integration secret-file access}"';
    const section = (name: string): string => {
      const start = compose.indexOf(`\n  ${name}:\n`);
      const next = compose.slice(start + 3).search(/\n  [a-z]/);
      return compose.slice(start, next < 0 ? undefined : start + 3 + next);
    };

    expect(section('bot')).toContain(`    group_add:\n      ${supplementalGroup}`);
    expect(section('worker')).toContain(`    group_add:\n      ${supplementalGroup}`);
    expect(compose).not.toContain('TOPOMARE_MFA_WHATSAPP_');
  });

  it('keeps receiver-only MFA configuration out of the rendered operator console service', () => {
    const compose = readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');
    const operatorConsole = compose.slice(
      compose.indexOf('  operator-console:'),
      compose.indexOf('\nvolumes:')
    );

    expect(operatorConsole).toContain(
      'command: ["node", "dist/src/platform/operatorConsole/bootstrap.js"]'
    );
    expect(operatorConsole).not.toContain('TOPOMARE_MFA_WHATSAPP_');
  });

  it('publishes the account runtime only through an explicit loopback host listener', () => {
    const base = readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');
    // Standalone bots are reached over the Docker network: the base file publishes no account port.
    expect(base).not.toMatch(/ports:[\s\S]{0,80}ACCOUNT_RUNTIME_HOST_PORT/);
    const compose = readFileSync(path.join(process.cwd(), 'docker-compose.production.yml'), 'utf8');
    const exactPublication = '"127.0.0.1:${ACCOUNT_RUNTIME_HOST_PORT:?ACCOUNT_RUNTIME_HOST_PORT is required for the loopback account-runtime listener}:${APP_PORT:-3000}"';

    expect(compose).toContain(exactPublication);
    expect(compose).not.toContain('"${APP_PORT:-3000}:${APP_PORT:-3000}"');
    expect(compose).not.toContain('${ACCOUNT_RUNTIME_HOST_PORT:-');
  });

  it('keeps the documented managed runtime port clear of central Topomare listeners', () => {
    const example = readFileSync(path.join(process.cwd(), '.env.docker.example'), 'utf8');
    const documentedPort = example.match(/^ACCOUNT_RUNTIME_HOST_PORT=(\d+)$/m)?.[1];

    expect(documentedPort).toBe(String(MANAGED_ACCOUNT_RUNTIME_PORT_START));
    expect(MANAGED_ACCOUNT_RUNTIME_PORT_START).toBe(3220);
    expect([3200, 3210, 3211, 3212, 3213]).not.toContain(MANAGED_ACCOUNT_RUNTIME_PORT_START);
  });

  it('keeps the documented OIDC issuer aligned with the central production realm', () => {
    const example = readFileSync(path.join(process.cwd(), '.env.docker.example'), 'utf8');

    expect(example).toMatch(/^TOPOMARE_OIDC_ISSUER=https:\/\/auth\.topomare\.de\/realms\/topomare$/m);
    expect(example).not.toContain('TOPOMARE_OIDC_ISSUER=https://id.topomare.de/');
  });

  it('removes the app-managed Tailscale service', () => {
    const compose = readFileSync(path.join(process.cwd(), 'docker-compose.yml'), 'utf8');
    const tailscaleImageLines = compose.match(/^\s+image:\s+docker\.io\/tailscale\/tailscale\S*$/gm) ?? [];

    expect(tailscaleImageLines).toEqual([]);
    expect(compose).not.toContain('tailscale-operator-console:');
    expect(compose).not.toContain('tailscale/tailscale:latest');
  });

  it('reads a RuntimeBindingConfig control with env fallback and DB override', async () => {
    const { service } = fixture({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nWA_LINK_METHOD=qr\n',
      db: fakeDb({
        runtimeBindingConfig: {
          configJson: { WA_LINK_METHOD: 'pairing_code' },
          updatedAt: new Date('2026-06-16T10:00:00Z'),
          importedFromEnvAt: null
        }
      })
    });

    const value = await service.controlValue('runtimeBinding.WA_LINK_METHOD', SELECTED_RUNTIME);

    expect(value).toMatchObject({
      effectiveValue: 'pairing_code',
      source: 'db',
      envFallback: 'qr',
      dbOverride: 'pairing_code',
      restartRequirement: 'NO_RESTART'
    });
  });

  it('patches RuntimeBindingConfig controls', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });

    const value = await service.patchControl('runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT', { ...SELECTED_RUNTIME, value: false });

    expect(value.source).toBe('db');
    expect(db.state.runtimeBindingConfig?.configJson).toMatchObject({ START_ON_OPERATOR_CONSOLE_BOOT: false });
  });

  it('saves the boot flag control to the env file too, so the row and env never disagree on it', async () => {
    // 12-07: "Start with the console" wrote only the row; the env kept "false", and the console then
    // refused every start and restart of the bot (the MFA sender among them).
    const db = fakeDb();
    const { service, repoRoot } = fixture({
      db,
      envText: 'WHATSAPP_SESSION_ID=docker-local\nRUNTIME_BINDING_ID=docker-local\nWHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\n'
        + 'START_ON_OPERATOR_CONSOLE_BOOT="false"\nWA_LINK_METHOD=qr\n'
    });
    const envPath = path.join(repoRoot, '.env.bot-a');

    await service.patchControl('runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT', { ...SELECTED_RUNTIME, value: true });

    expect(db.state.runtimeBindingConfig?.configJson).toMatchObject({ START_ON_OPERATOR_CONSOLE_BOOT: true });
    expect(readEnvMap(envPath, '').START_ON_OPERATOR_CONSOLE_BOOT).toBe('true');
    expect(bindingConfigDrift(readEnvMap(envPath, ''), db.state.runtimeBindingConfig?.configJson)).toEqual([]);

    // A key outside the role keys stays a row-only override, and clearing the flag (no override) leaves the env alone.
    await service.patchControl('runtimeBinding.WA_LINK_METHOD', { ...SELECTED_RUNTIME, value: 'pairing_code' });
    await service.patchControl('runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT', { ...SELECTED_RUNTIME, clear: true });
    expect(readEnvMap(envPath, '')).toMatchObject({ WA_LINK_METHOD: 'qr', START_ON_OPERATOR_CONSOLE_BOOT: 'true' });
    expect(db.state.runtimeBindingConfig?.configJson).not.toHaveProperty('START_ON_OPERATOR_CONSOLE_BOOT');
  });

  it('adds the boot flag to an env file that lacks it', async () => {
    const db = fakeDb();
    const { service, repoRoot } = fixture({ db });

    await service.patchControl('runtimeBinding.START_ON_OPERATOR_CONSOLE_BOOT', { ...SELECTED_RUNTIME, value: true });

    const env = readEnvMap(path.join(repoRoot, '.env.bot-a'), '');
    expect(env).toMatchObject({ RUNTIME_BINDING_ID: 'docker-local', START_ON_OPERATOR_CONSOLE_BOOT: 'true' });
    expect(bindingConfigDrift(env, db.state.runtimeBindingConfig?.configJson)).toEqual([]);
  });

  it('patches DB-backed bot settings', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });

    const value = await service.patchControl('botSetting.languagePack.translateOnSync', { value: true });

    expect(value.source).toBe('db');
    expect(db.state.botSetting?.valueJson).toBe(true);
  });

  it('reports only actual persisted control changes across repeated set and clear patches', async () => {
    const { service } = fixture({ db: fakeDb() });

    const firstSet = await service.patchControlWithResult('botSetting.languagePack.translateOnSync', { value: true });
    const repeatedSet = await service.patchControlWithResult('botSetting.languagePack.translateOnSync', { value: true });
    const firstClear = await service.patchControlWithResult('botSetting.languagePack.translateOnSync', { clear: true });
    const repeatedClear = await service.patchControlWithResult('botSetting.languagePack.translateOnSync', { clear: true });

    expect(firstSet.changed).toBe(true);
    expect(repeatedSet.changed).toBe(false);
    expect(firstClear.changed).toBe(true);
    expect(firstClear.auditContext).toEqual({ clear: true });
    expect(repeatedClear.changed).toBe(false);
  });

  it('reads plugin controls for a shared profile and preserves account-default isolation', async () => {
    const db = fakeDb({ scopes: [
      { id: 'shared', whatsAppAccountId: 'other-account', kind: 'GROUP_BUNDLE' },
      { id: 'other-defaults', whatsAppAccountId: 'other-account', kind: 'GLOBAL' }
    ] });
    const { service } = fixture({ db });
    const control = 'plugin.official.nl-assistant.enabled';
    await expect(service.controlValue(control, { ...SELECTED_RUNTIME, profileId: 'shared' }))
      .resolves.toMatchObject({ effectiveValue: false });
    await expect(service.controlValue(control, { ...SELECTED_RUNTIME, profileId: 'other-defaults' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it('reads and patches plugin scope config controls for a selected scope', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstances: [{
        pluginId: 'official.nl-assistant',
        botProfileId: 'scope-1',
        enabled: true,
        configJson: { enabled: true, maxWorkflowTurns: 8 },
        updatedAt: new Date('2026-06-16T11:00:00Z')
      }]
    });
    const { service } = fixture({ db });

    const current = await service.controlValue('plugin.official.nl-assistant.enabled', { ...SELECTED_RUNTIME, profileId: 'scope-1' });
    const updated = await service.patchControl('plugin.official.nl-assistant.maxWorkflowTurns', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 25
    });

    expect(current).toMatchObject({ effectiveValue: true, source: 'db' });
    expect(updated).toMatchObject({ effectiveValue: 25, source: 'db' });
    expect(db.state.pluginInstances[0]?.enabled).toBe(true);
    expect(db.state.pluginInstances[0]?.configJson).toMatchObject({
      enabled: true,
      maxWorkflowTurns: 25
    });
  });

  it('queues scope configuration application when a saved plugin declares that job', async () => {
    const enqueued: Array<{ pluginId: string; profileId: string; jobName?: string }> = [];
    const originalGet = pluginRegistry.getPluginManifest;
    vi.spyOn(pluginRegistry, 'getPluginManifest').mockImplementation((pluginId: string) => {
      const manifest = pluginId === assistantManifest.pluginId ? assistantManifest : originalGet(pluginId);
      if (!manifest || pluginId !== 'official.nl-assistant') return manifest;
      return { ...manifest, backgroundJobs: ['profile.configuration.changed'] };
    });
    const originalOptions = pluginConfig.pluginManagerOptionsFromConfig;
    vi.spyOn(pluginConfig, 'pluginManagerOptionsFromConfig').mockImplementation((config) => ({
      ...originalOptions(config),
      async enqueueProfileConfigurationChange(pluginId, profileId, jobName) {
        enqueued.push({ pluginId, profileId, ...(jobName ? { jobName } : {}) });
      }
    }));
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstances: [{
        pluginId: 'official.nl-assistant',
        botProfileId: 'scope-1',
        enabled: true,
        configJson: { enabled: true, maxWorkflowTurns: 8 },
        updatedAt: new Date('2026-06-16T11:00:00Z')
      }]
    });
    const { service } = fixture({ db });

    await service.patchControl('plugin.official.nl-assistant.maxWorkflowTurns', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 25
    });

    expect(enqueued).toEqual([{
      pluginId: 'official.nl-assistant',
      profileId: 'scope-1',
      jobName: 'profile.configuration.changed'
    }]);
  });

  it('does not queue scope configuration application for a disabled plugin', async () => {
    const enqueued: string[] = [];
    const originalGet = pluginRegistry.getPluginManifest;
    vi.spyOn(pluginRegistry, 'getPluginManifest').mockImplementation((pluginId: string) => {
      const manifest = pluginId === assistantManifest.pluginId ? assistantManifest : originalGet(pluginId);
      if (!manifest || pluginId !== 'official.nl-assistant') return manifest;
      return { ...manifest, backgroundJobs: ['profile.configuration.changed'] };
    });
    const originalOptions = pluginConfig.pluginManagerOptionsFromConfig;
    vi.spyOn(pluginConfig, 'pluginManagerOptionsFromConfig').mockImplementation((config) => ({
      ...originalOptions(config),
      async enqueueProfileConfigurationChange(pluginId) {
        enqueued.push(pluginId);
      }
    }));
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstances: [{
        pluginId: 'official.nl-assistant',
        botProfileId: 'scope-1',
        enabled: false,
        configJson: { enabled: true, maxWorkflowTurns: 8 },
        updatedAt: new Date('2026-06-16T11:00:00Z')
      }]
    });
    const { service } = fixture({ db });

    await service.patchControl('plugin.official.nl-assistant.maxWorkflowTurns', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 25
    });

    expect(enqueued).toEqual([]);
  });

  it('verifies only the requested plugin once across concurrent controls and observes later removal', async () => {
    const db = fakeDb({
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }, {
        pluginId: 'fixture.planner',
        packageManifestJson: plannerPackage
      }]
    });
    const { service } = fixture({ db });
    const descriptor = await service.getControlDescriptor('plugin.official.piwigo-gallery.maxFileBytes');
    const load = vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation');
    const read = service.createReadSession(SELECTED_RUNTIME);

    const values = await Promise.all(Array.from({ length: 8 }, () => read(descriptor)));
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]?.[0].pluginId).toBe('official.piwigo-gallery');
    expect(values[0]?.effectiveValue).toBeTypeOf('number');
    expect(values.every((value) => value.effectiveValue === values[0]?.effectiveValue)).toBe(true);

    db.state.pluginInstallations[0]!.status = 'REMOVED';
    const nextRead = service.createReadSession(SELECTED_RUNTIME);
    const afterRemoval = await nextRead(descriptor);
    expect(load).toHaveBeenCalledTimes(1);
    expect(afterRemoval.effectiveValue).toBeUndefined();
  }, PLUGIN_PACKAGE_LOAD_TIMEOUT_MS);

  it('retries a failed plugin verification in a new controls request', async () => {
    const db = fakeDb({
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });
    const descriptor = await service.getControlDescriptor('plugin.official.piwigo-gallery.maxFileBytes');
    const load = vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockRejectedValueOnce(new Error('Temporary load failure'));
    const read = service.createReadSession(SELECTED_RUNTIME);

    await Promise.all([read(descriptor), read(descriptor)]);
    expect(load).toHaveBeenCalledTimes(1);
    const retried = await service.createReadSession(SELECTED_RUNTIME)(descriptor);
    expect(load).toHaveBeenCalledTimes(2);
    expect(retried.effectiveValue).toBeTypeOf('number');
  }, PLUGIN_PACKAGE_LOAD_TIMEOUT_MS);


  it('patches installed plugin controls using the package configuration schema', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });

    const updated = await service.patchControl('plugin.official.piwigo-gallery.maxFileBytes', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 1024
    });

    expect(updated).toMatchObject({ effectiveValue: 1024, source: 'db' });
    expect(db.state.pluginInstances[0]).toMatchObject({
      pluginId: 'official.piwigo-gallery',
      botProfileId: 'scope-1',
      enabled: false,
      configJson: expect.objectContaining({
        enabled: false,
        maxFileBytes: 1024
      })
    });
  }, PLUGIN_PACKAGE_LOAD_TIMEOUT_MS);

  it('persists the confirmation and allowed settings for a profile policy', async () => {
    const fetchMock = vi.fn(async (url: URL) => new Response(JSON.stringify(
      String(url).includes('/internal/runtime/status')
        ? runtimeBridgeStatusFixture()
        : {
            ok: true,
            actionId: 'fixture.planner.recoverJobs',
            result: { enqueued: 1 }
          }
    ), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }));
    vi.stubGlobal('fetch', fetchMock);
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'fixture.planner',
        packageManifestJson: plannerPackage
      }]
    });
    const { service } = fixture({
      db,
      runtimeBridgeTarget: () => ({
        whatsAppSessionId: 'docker-local',
        runtimeBindingId: 'docker-local',
        whatsAppAccountId: 'docker-local',
        appBaseUrl: 'http://localhost:3000',
        token: 'bridge-token'
      })
    });
    const controlId = 'plugin.fixture.planner.suggestion.policy';
    const noticeEnabledControlId = 'plugin.fixture.planner.suggestion.notice.enabled';
    const noticeTemplateControlId = 'plugin.fixture.planner.suggestion.notice.template';

    const initial = await service.controlValue(controlId, { ...SELECTED_RUNTIME, profileId: 'scope-1' });
    const initialNoticeEnabled = await service.controlValue(noticeEnabledControlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1'
    });
    const initialNoticeTemplate = await service.controlValue(noticeTemplateControlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1'
    });
    await expect(service.patchControl(controlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'auto_convert'
    })).rejects.toMatchObject({ statusCode: 409 });
    const updated = await service.patchControl(controlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'auto_convert',
      confirm: true
    });

    expect(initial).toMatchObject({
      effectiveValue: 'off',
      source: 'default',
      descriptor: {
        dangerous: true,
        confirmation: { required: true },
        schema: {
          type: 'enum',
          enum: [
            { value: 'off', label: 'Off' },
            { value: 'auto_convert', label: 'Automatically convert' }
          ]
        },
        ui: { widget: 'segmented' }
      }
    });
    expect(updated).toMatchObject({ effectiveValue: 'auto_convert', source: 'db' });
    expect(initialNoticeEnabled).toMatchObject({
      effectiveValue: true,
      source: 'default',
      descriptor: { ui: { widget: 'toggle' } }
    });
    // Saved wording is a localized configured-text value with its own editor.
    expect(initialNoticeTemplate).toMatchObject({
      effectiveValue: {
        $text: { en: expect.stringContaining('guided event setup') },
        defaultLocale: 'en'
      },
      source: 'default',
      descriptor: {
        schema: { type: 'object' },
        ui: { widget: 'localized-text' }
      }
    });
    await service.patchControl(noticeEnabledControlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: false
    });
    await service.patchControl(noticeTemplateControlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'I will guide you through event setup now.'
    });
    expect(db.state.pluginInstances[0]).toMatchObject({
      pluginId: 'fixture.planner',
      botProfileId: 'scope-1',
      enabled: false,
      configJson: expect.objectContaining({
        suggestion: {
          policy: 'auto_convert',
          notice: {
            textVersion: 1,
            enabled: false,
            // Stored as localized configured text. Since 12-09 (#348) other languages keep their wording until the
            // background translator replaces it, instead of copying the edited source text.
            template: {
              $text: {
                en: 'I will guide you through event setup now.',
                'pt-PT': expect.any(String)
              },
              defaultLocale: 'en'
            }
          }
        }
      })
    });
    expect(db.state.pluginInstances[0]?.configJson).not.toHaveProperty('suggestedTitle');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      new URL('http://localhost:3000/internal/admin/actions/fixture.planner.recoverJobs'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-wa-bot-admin-token': 'bridge-token' })
      })
    ));
    await expect(service.patchControl(controlId, {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'legacy_enabled',
      confirm: true
    })).rejects.toThrow(/one of: off, auto_convert/i);
  }, PLUGIN_PACKAGE_LOAD_TIMEOUT_MS);

  it('reads top-level plugin enabled controls from runtime enablement state', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }],
      pluginInstances: [{
        pluginId: 'official.piwigo-gallery',
        botProfileId: 'scope-1',
        enabled: false,
        configJson: { enabled: true, maxFileBytes: 1024 },
        updatedAt: new Date('2026-06-16T11:00:00Z')
      }]
    });
    const { service } = fixture({ db });

    const value = await service.controlValue('plugin.official.piwigo-gallery.enabled', { ...SELECTED_RUNTIME, profileId: 'scope-1' });

    expect(value).toMatchObject({ effectiveValue: false, source: 'db', dbOverride: false });
  });

  it('starts unsaved plugin wording in the scope language, so a first edit is stored as the original', async () => {
    const db = fakeDb({
      scopeLocales: { 'scope-1': 'pt-PT' },
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'fixture.planner',
        packageManifestJson: plannerPackage
      }]
    });
    const { service } = fixture({ db });
    const controlId = 'plugin.fixture.planner.suggestion.notice.template';
    const initial = await service.controlValue(controlId, { ...SELECTED_RUNTIME, profileId: 'scope-1' });
    const seeded = initial.effectiveValue as { $text: Record<string, string>; defaultLocale: string };
    expect(initial.source).toBe('default');
    expect(seeded.defaultLocale).toBe('pt-PT');
    expect(seeded.$text['pt-PT']).not.toBe(seeded.$text.en);

    await service.patchControl(controlId, {
      ...SELECTED_RUNTIME, profileId: 'scope-1', fieldPath: ['$text', 'pt-PT'],
      expectedValue: seeded.$text['pt-PT'], value: 'Vou guiar-te na criação do evento.', translateFromSource: true
    });
    type Stored = {
      messages: { defaultLocale: string };
      eventProfiles: Array<{ label: { defaultLocale: string } }>;
      suggestion: { notice: { template: unknown } };
    };
    let stored = db.state.pluginInstances[0]?.configJson as Stored;
    // The first edit replaces the corresponding English default in the same save.
    expect(stored.suggestion.notice.template).toEqual({
      $text: { 'pt-PT': 'Vou guiar-te na criação do evento.', en: 'Vou guiar-te na criação do evento.' },
      defaultLocale: 'pt-PT'
    });
    expect(stored.messages.defaultLocale).toBe('pt-PT');
    expect(stored.eventProfiles.every(profile => profile.label.defaultLocale === 'pt-PT')).toBe(true);
    const scope = { ...SELECTED_RUNTIME, profileId: 'scope-1' };
    expect((await service.textTranslationStatus(controlId, scope)).pending).toBe(0);

    await service.flushTextTranslation(controlId, scope);
    await service.runDueTextTranslations();
    stored = db.state.pluginInstances[0]?.configJson as Stored;
    expect(stored.suggestion.notice.template).toEqual({
      $text: { 'pt-PT': 'Vou guiar-te na criação do evento.', en: 'Vou guiar-te na criação do evento.' },
      defaultLocale: 'pt-PT'
    });
    expect(await service.textTranslationStatus(controlId, scope)).toMatchObject({ pending: 0, attempts: 0 });
    service.stopBackgroundWork();
  });

  it('patches top-level plugin enabled controls through plugin scope enablement', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });

    const value = await service.patchControl('plugin.official.piwigo-gallery.enabled', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: true
    });

    expect(value).toMatchObject({ effectiveValue: true, source: 'db', dbOverride: true });
    expect(db.state.pluginInstances[0]).toMatchObject({
      pluginId: 'official.piwigo-gallery',
      botProfileId: 'scope-1',
      enabled: true,
      configJson: expect.objectContaining({
        enabled: true
      })
    });
  });

  it('patches the Piwigo media dump hint through the installed catalog control', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });

    const updated = await service.patchControl('plugin.official.piwigo-gallery.mediaDumpDocumentsHint', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'Send those as documents and I will upload them.'
    });

    expect(updated).toMatchObject({
      effectiveValue: 'Send those as documents and I will upload them.',
      source: 'db'
    });
    expect(db.state.pluginInstances[0]).toMatchObject({
      pluginId: 'official.piwigo-gallery',
      botProfileId: 'scope-1',
      configJson: expect.objectContaining({
        mediaDumpDocumentsHint: 'Send those as documents and I will upload them.'
      })
    });
  });

  it('patches the Piwigo album announcement template through the installed catalog control', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });

    const updated = await service.patchControl('plugin.official.piwigo-gallery.newAlbumAnnouncementTemplate', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1',
      value: 'Novo álbum {album} em {site}, por {user}.'
    });

    expect(updated).toMatchObject({
      effectiveValue: 'Novo álbum {album} em {site}, por {user}.',
      source: 'db',
      descriptor: {
        ui: {
          multiline: true,
          templateVariables: [
            { token: 'album', label: 'Album name' },
            { token: 'site', label: 'Gallery site' },
            { token: 'user', label: 'Uploader' }
          ]
        }
      }
    });
    expect(db.state.pluginInstances[0]).toMatchObject({
      pluginId: 'official.piwigo-gallery',
      botProfileId: 'scope-1',
      configJson: expect.objectContaining({
        newAlbumAnnouncementTemplate: 'Novo álbum {album} em {site}, por {user}.'
      })
    });
  });

  it('uses installed package metadata for controls and refreshes them after package adoption', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      pluginInstallations: [
        {
          pluginId: 'official.weather',
          packageManifestJson: officialCatalogPackageWithControlPaths('weather', [])
        },
        {
          pluginId: 'official.piwigo-gallery',
          packageManifestJson: officialCatalogPackageWithControlPaths('piwigo-gallery', ['enabled', 'autoFinalizeMinutes', 'maxFileBytes'])
        }
      ]
    });
    const { service } = fixture({ db });

    const stalePaths = pluginControlPathsByPlugin(await service.listControls());
    expect(stalePaths.get('official.weather') ?? []).toEqual([]);
    expect(stalePaths.get('official.piwigo-gallery')).not.toContain('announcementGroupWid');
    for (const installation of db.state.pluginInstallations) {
      installation.packageManifestJson = catalogContract(officialPluginInstallation(installation.pluginId).packageManifestJson);
    }
    const { service: adoptedService } = fixture({ db });

    const controls = await adoptedService.listControls();
    const pathsByPlugin = pluginControlPathsByPlugin(controls);
    const weatherCacheTtl = await adoptedService.controlValue('plugin.official.weather.cacheTtlSeconds', { ...SELECTED_RUNTIME, profileId: 'scope-1' });
    const piwigoAnnouncementGroup = await adoptedService.controlValue('plugin.official.piwigo-gallery.announcementGroupWid', { ...SELECTED_RUNTIME, profileId: 'scope-1' });

    expect(pathsByPlugin.get('official.weather')).toEqual(expect.arrayContaining([
      'provider', 'cacheTtlSeconds', 'units.temperatureUnit'
    ]));
    expect(pathsByPlugin.get('official.piwigo-gallery')).toEqual(expect.arrayContaining([
      'announcementGroupWid',
      'mediaDumpDocumentsHint',
      'newAlbumAnnouncementDelayMinutes',
      'newAlbumAnnouncementTemplate'
    ]));
    expect(weatherCacheTtl).toMatchObject({ effectiveValue: 600, source: 'default' });
    expect(piwigoAnnouncementGroup).toMatchObject({ effectiveValue: '', source: 'default' });
  }, PLUGIN_PACKAGE_LOAD_TIMEOUT_MS);

  it('defaults Piwigo announcement group to the scoped community announcement group', async () => {
    const db = fakeDb({
      scopes: [{ id: 'scope-1', whatsAppAccountId: 'docker-local' }],
      groups: [
        {
          id: 'community',
          chatId: 'community@g.us',
          displayName: 'Topomare Community',
          unitIds: ['scope-1'],
          communityMetadata: { isCommunity: true },
          coverageGrant: { enabled: true }
        },
        {
          id: 'announcements',
          chatId: 'announcements@g.us',
          displayName: 'Announcements',
          unitIds: ['scope-1'],
          communityMetadata: {
            linkedParentChatId: 'community@g.us',
            isCommunityAnnounce: true
          }
        }
      ],
      pluginInstallations: [{
        pluginId: 'official.piwigo-gallery',
        packageManifestJson: JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests/piwigo-gallery/wa-plugin.json'), 'utf8'))
      }]
    });
    const { service } = fixture({ db });

    const value = await service.controlValue('plugin.official.piwigo-gallery.announcementGroupWid', {
      ...SELECTED_RUNTIME,
      profileId: 'scope-1'
    });

    expect(value).toMatchObject({
      effectiveValue: 'announcements@g.us',
      defaultValue: 'announcements@g.us',
      source: 'default',
      dynamicOptions: expect.arrayContaining([
        expect.objectContaining({
          value: 'announcements@g.us',
          label: 'Announcements',
          reference: 'announcements@g.us'
        })
      ])
    });
  });

  it('requires a Bot Profile when patching plugin settings', async () => {
    const { service } = fixture();

    await expect(service.patchControl('plugin.official.nl-assistant.enabled', { ...SELECTED_RUNTIME, value: true })).rejects.toThrow('requires a Bot Profile');
  });

  it('stores the archive site selection separately from retired capture and account read switches', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });
    for (const id of ['chatArchive.includeCommands', 'chatArchive.includeBotMessages', 'chatArchive.includePrivateChats',
      'chatArchive.requireScope', 'chatArchive.requireManagedGroup', 'chatArchive.archivePrivateChats', 'chatArchive.unitIds',
      'chatArchive.retentionDays', 'transport.readReceipts.groups', 'transport.readReceipts.privateChats']) {
      await expect(service.patchControl('runtime.' + id, { ...SELECTED_RUNTIME, value: true }))
        .rejects.toThrow('Unknown operator-console control');
    }
    await service.patchControl('runtime.chatArchive.servedUnitIds', { ...SELECTED_RUNTIME, value: ['unit-1'] });
    expect(db.state.runtimeSettingsByKey.get('chatArchive.servedUnits')?.valueJson).toEqual({ unitIds: ['unit-1'] });
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('prefers the account archive selection when a global fallback also exists', async () => {
    const timestamp = new Date('2026-06-16T10:00:00Z');
    const db = fakeDb({
      runtimeSetting: {
        valueJson: { unitIds: ['account-unit'] },
        updatedAt: timestamp,
        importedFromEnvAt: null
      },
      globalRuntimeSetting: {
        valueJson: { unitIds: ['global-scope'] },
        updatedAt: timestamp,
        importedFromEnvAt: null
      }
    });
    const { service } = fixture({ db });

    await expect(service.controlValue(
      'runtime.chatArchive.servedUnitIds',
      SELECTED_RUNTIME
    )).resolves.toMatchObject({ effectiveValue: ['account-unit'], source: 'db' });
    await service.patchControl('runtime.chatArchive.servedUnitIds', {
      ...SELECTED_RUNTIME,
      value: ['account-scope']
    });

    expect(db.state.runtimeSetting?.valueJson).toEqual({
      unitIds: ['account-scope']
    });
    expect(db.state.runtimeSetting?.valueJson).not.toMatchObject({ unitIds: ['global-scope'] });
  });

  it('rejects group-control cooldown edits that violate aggregate policy invariants', async () => {
    // 12-09: both pauses are at least 5 minutes and at most an hour (initial) or a day (maximum), so a breach takes a
    // saved value first.
    const groupPacing = (db: ReturnType<typeof fakeDb>) => db.state.runtimeSettingsByKey.get('transport.groupControlGovernor')?.valueJson;
    const highBaseDb = fakeDb();
    const { service: highBaseService } = fixture({ db: highBaseDb });
    await highBaseService.patchControl('runtime.transport.groupControlGovernor.maxCooldownMs', { ...SELECTED_RUNTIME, value: 600_000 });
    const savedHighBase = structuredClone(groupPacing(highBaseDb));
    await expect(highBaseService.patchControl(
      'runtime.transport.groupControlGovernor.baseCooldownMs',
      { ...SELECTED_RUNTIME, value: 900_000 }
    )).rejects.toThrow('maximum cooldown must be at least the base cooldown');
    expect(groupPacing(highBaseDb)).toEqual(savedHighBase);

    const lowMaximumDb = fakeDb();
    const { service: lowMaximumService } = fixture({ db: lowMaximumDb });
    await lowMaximumService.patchControl('runtime.transport.groupControlGovernor.baseCooldownMs', { ...SELECTED_RUNTIME, value: 1_200_000 });
    const savedLowMaximum = structuredClone(groupPacing(lowMaximumDb));
    await expect(lowMaximumService.patchControl(
      'runtime.transport.groupControlGovernor.maxCooldownMs',
      { ...SELECTED_RUNTIME, value: 600_000 }
    )).rejects.toThrow('maximum cooldown must be at least the base cooldown');
    expect(groupPacing(lowMaximumDb)).toEqual(savedLowMaximum);
  });

  it('keeps native message formats configurable by ID without a console page', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });
    const control = 'runtime.transport.nativeControls.list';
    await service.patchControl(control, { value: false });
    expect(db.state.runtimeSettingsByKey.get('transport.nativeControls')?.valueJson).toMatchObject({ list: false });
    expect((await service.controlValue(control, {})).effectiveValue).toBe(false);
  });

  it('applies complete platform traffic presets atomically and rejects unknown selections', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });
    const groupPacing = () => db.state.runtimeSettingsByKey.get('transport.groupControlGovernor')?.valueJson;
    const privateLimits = () => db.state.runtimeSettingsByKey.get('transport.privateMessageSafety')?.valueJson;
    for (const preset of [...TRAFFIC_PRESETS].reverse()) {
      const result = await service.applyTrafficPreset({ ...SELECTED_RUNTIME, presetId: preset.id });
      expect(groupPacing()).toEqual(preset.values);
      expect(privateLimits()).toEqual(preset.privateValues);
      expect(result.controls).toHaveLength(47);
    }
    // One transaction per preset, locking both settings.
    expect(db.$executeRaw).toHaveBeenCalledTimes(6);
    await expect(service.applyTrafficPreset({ ...SELECTED_RUNTIME, presetId: 'unknown' })).rejects.toThrow('Unknown traffic preset');
    // Traffic settings now apply to the platform even without a selected runtime.
    const preset = TRAFFIC_PRESETS[0]!;
    await service.applyTrafficPreset({ presetId: preset.id });
    expect(groupPacing()).toEqual(preset.values);
    expect(privateLimits()).toEqual(preset.privateValues);
    expect(db.$executeRaw).toHaveBeenCalledTimes(8);
  });

  it('applies the platform traffic limits to pacing settings', async () => {
    const db = fakeDb();
    const { service } = fixture({ db });
    const lookups = 'runtime.transport.groupControlGovernor.lookupBurst';
    const highest = 'runtime.transport.trafficLimits.groupControlGovernor.lookupBurst.max';
    const lowest = 'runtime.transport.trafficLimits.groupControlGovernor.lookupBurst.min';
    await expect(service.patchControl(lookups, { ...SELECTED_RUNTIME, value: 40 })).rejects.toThrow('Lookups at once must be at most 20.');
    await expect(service.controlValue(lookups, SELECTED_RUNTIME)).resolves.toMatchObject({ descriptor: { schema: { min: 1, max: 20 } } });
    // A limit asks first, and is a setting of the account.
    await expect(service.patchControl(highest, { ...SELECTED_RUNTIME, value: 40 })).rejects.toThrow('Confirmation required');
    await service.patchControl(highest, { ...SELECTED_RUNTIME, value: 40, confirm: true });
    expect(db.state.runtimeSettingsByKey.get('transport.trafficLimits')?.valueJson).toEqual({ groupControlGovernor: { lookupBurst: { max: 40 } } });
    await expect(service.patchControl(lookups, { ...SELECTED_RUNTIME, value: 40 }))
      .resolves.toMatchObject({ effectiveValue: 40, descriptor: { schema: { min: 1, max: 40 } } });
    expect(db.state.runtimeSettingsByKey.get('transport.groupControlGovernor')?.valueJson).toEqual({ lookupBurst: 40 });
    // A lowest can't pass its highest, nor a highest its lowest.
    await expect(service.patchControl(lowest, { ...SELECTED_RUNTIME, value: 50, confirm: true })).rejects.toThrow('must be at most 40');
    await service.patchControl(lowest, { ...SELECTED_RUNTIME, value: 5, confirm: true });
    await expect(service.patchControl(highest, { ...SELECTED_RUNTIME, value: 3, confirm: true })).rejects.toThrow('must be at least 5');
    // Lowered below the saved value: the setting reads as what the bots use, the limit, and says so.
    await service.patchControl(highest, { ...SELECTED_RUNTIME, value: 30, confirm: true });
    const lowered = await service.controlValue(lookups, SELECTED_RUNTIME);
    expect(lowered).toMatchObject({ effectiveValue: 30, dbOverride: 40, descriptor: { schema: { min: 5, max: 30 } } });
    expect(lowered.validationWarnings.join(' ')).toContain('platform pacing limits make it 30');
    expect(db.state.runtimeSettingsByKey.get('transport.trafficLimits')?.valueJson)
      .toEqual({ groupControlGovernor: { lookupBurst: { min: 5, max: 30 } } });
  });

  it('rejects invalid ports and editing deployment-owned secret configuration', async () => {
    const { service } = fixture();

    await expect(service.patchControl('bootstrap.OPERATOR_CONSOLE_PORT', { value: 70000 })).rejects.toThrow('at most 65535');
    await expect(service.patchControl('bootstrap.VAULT_ADDR', { value: 'not-a-url' })).rejects.toThrow('Unknown operator-console control');
    await expect(service.patchControl('internal.SECRET_ENCRYPTION_KEY', { value: 'short' })).rejects.toThrow('not configurable');
  });

  it('redacts secret controls to configured state', async () => {
    const { service } = fixture({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nSECRET_ENCRYPTION_KEY=super-secret-material\n'
    });

    const value = await service.controlValue('internal.SECRET_ENCRYPTION_KEY');

    expect(value.redacted).toBe(true);
    expect(value.effectiveValue).toEqual({ configured: true });
    expect(JSON.stringify(value)).not.toContain('super-secret-material');
  });

  it('requires confirmation for dangerous Docker lifecycle actions and returns Compose command specs', () => {
    const { service } = fixture();

    expect(() => service.executeDockerLifecycleAction('compose.bot.restart', {})).toThrow('Confirmation required');
    expect(service.executeDockerLifecycleAction('compose.bot.restart', { confirm: true })).toMatchObject({
      ok: true,
      actionId: 'compose.bot.restart',
      command: {
        command: DOCKER_COMMAND,
        args: ['compose', 'up', '-d', '--build', '--force-recreate', 'bot'],
        display: 'docker compose up -d --build --force-recreate bot'
      }
    });
    expect(service.executeDockerLifecycleAction('compose.bot.restart', { confirm: true, envFile: '.env.bot-a' })).toMatchObject({
      command: {
        command: DOCKER_COMMAND,
        args: [
          'compose',
          '-f',
          'docker-compose.yml',
          '-f',
          'docker-compose.external-infra.yml',
          '--env-file',
          '.env.bot-a',
          '-p',
          'wa-bot-bot-a',
          'up',
          '-d',
          '--build',
          '--force-recreate',
          'bot'
        ],
        display: 'docker compose -f docker-compose.yml -f docker-compose.external-infra.yml --env-file .env.bot-a -p wa-bot-bot-a up -d --build --force-recreate bot'
      }
    });
  });

  it('exposes a runtime bridge unavailable error shape', async () => {
    const { accountRuntimes } = fixtureInstances({
      envText: 'APP_BASE_URL=http://localhost:39999\nBOT_INTERNAL_ADMIN_TOKEN=token\n'
    });

    await expect(accountRuntimes.runtimeBridgeStatus()).resolves.toMatchObject({
      healthReachable: false,
      lastBridgeError: {
        kind: 'bot_unconfigured'
      },
      liveWhatsappActionsAvailable: false
    });
  });

  it('marks the bridge unavailable when public health succeeds but authenticated status fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      statusCode: 403,
      error: 'Forbidden',
      message: 'Runtime admin actions require BOT_INTERNAL_ADMIN_TOKEN for non-loopback callers.'
    }), {
      status: 403,
      headers: { 'content-type': 'application/json' }
    })));
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: [
        'WHATSAPP_SESSION_ID=session-a',
        'RUNTIME_BINDING_ID=runtime-a',
        'WHATSAPP_ACCOUNT_ID=account-a',
        'APP_PORT=3210',
        'APP_BASE_URL=http://host.docker.internal:3210',
        'BOT_INTERNAL_ADMIN_TOKEN=bridge-token'
      ].join('\n'),
      healthResponding: async () => true
    });

    await expect(accountRuntimes.whatsappConnectionStatus('.env.bot-a')).resolves.toMatchObject({
      bridge: {
        healthReachable: true,
        bridgeActionAvailability: 'unavailable',
        liveWhatsappActionsAvailable: false,
        lastBridgeError: {
          kind: 'runtime_bridge_auth_failed',
          message: 'Runtime admin actions require BOT_INTERNAL_ADMIN_TOKEN for non-loopback callers.'
        }
      },
      runtimeStatus: null,
      runtimeStatusError: {
        kind: 'runtime_bridge_auth_failed',
        message: 'Runtime admin actions require BOT_INTERNAL_ADMIN_TOKEN for non-loopback callers.'
      }
    });
  });

  it('targets runtime bridge status by explicit env file', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    writeFileSync(path.join(repoRoot, '.env.bot-a'), 'WHATSAPP_ACCOUNT_ID=bot-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\nBOT_INTERNAL_ADMIN_TOKEN=token-a\n', 'utf8');
    const calls: Array<{ host?: string; port: number }> = [];
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: fakeDb() as never,
      healthResponding: async (input) => {
        calls.push({ ...(input.host ? { host: input.host } : {}), port: input.port });
        return false;
      }
    });

    await expect(accountRuntimes.runtimeBridgeStatus('.env.bot-a')).resolves.toMatchObject({
      envFile: '.env.bot-a',
      whatsAppAccountId: 'bot-a',
      appBaseUrl: 'http://host.docker.internal:3210',
      internalAdminToken: 'configured'
    });
    expect(calls).toEqual([{ host: 'host.docker.internal', port: 3210 }]);
  });

  it('detects a running bot through the Compose service health endpoint', async () => {
    const healthCalls: Array<{ host?: string; port: number }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=bot-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n',
      healthResponding: async (input) => {
        healthCalls.push({ ...(input.host ? { host: input.host } : {}), port: input.port });
        return input.host === 'bot' && input.port === 3000;
      }
    });

    const state = await accountRuntimes.runtimeState('.env.bot-a');

    expect(state.bot.running).toBe(true);
    expect(state.bot.external).toMatchObject({
      source: 'health',
      port: 3000,
      message: expect.stringContaining('http://bot:3000')
    });
    expect(healthCalls).toEqual([{ host: 'bot', port: 3000 }]);
  });

  it('does not recreate a bot when Compose service health already responds', async () => {
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'COMPOSE_INFRA_MODE=local\nWHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=bot-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      healthResponding: async (input) => input.host === 'bot' && input.port === 3000
    });

    await expect(accountRuntimes.startBot('.env.bot-a')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('already be running')
    });
    const state = await accountRuntimes.runtimeState('.env.bot-a');

    expect(state.bot.running).toBe(true);
    expect(state.bot.managed).toBe(false);
    expect(state.bot.exit).toMatchObject({
      task: 'duplicate-check',
      reason: expect.stringContaining('http://bot:3000')
    });
    expect(state.bot.lifecycle).toMatchObject({
      action: 'start',
      status: 'blocked',
      phase: 'preflight',
      message: expect.stringContaining('already be running')
    });
  });

  it('serves one container runtime row per env-file-backed bot', async () => {
    const db = fakeDb({
      whatsAppAccounts: [
        {
          id: 'wa-account-a',
          displayName: 'Support',
          wid: '15551234567@c.us',
          phoneNumber: '15551234567',
          lastReadyAt: new Date('2026-06-16T12:00:00Z')
        },
        {
          id: 'operator-console',
          displayName: 'Support',
          wid: '15551234567@c.us'
        },
        {
          id: 'docker-local',
          displayName: 'Support',
          wid: '15551234567@c.us'
        },
        {
          id: 'wa-missing-env',
          displayName: 'Support stale',
          wid: '15551234567@c.us'
        }
      ]
    });
    db.state.whatsAppSessions.push({
      id: 'account-a',
      displayName: 'Support phone',
      wid: '15551234567@c.us',
      whatsAppAccountId: 'wa-account-a',
      state: 'READY',
      readyAt: new Date('2026-06-16T12:00:00Z')
    });
    db.state.whatsAppSessions.push({
      id: 'operator-console',
      displayName: null,
      wid: '15551234567@c.us',
      whatsAppAccountId: 'operator-console',
      state: 'DISCONNECTED',
      readyAt: null
    });
    db.state.whatsAppSessions.push({
      id: 'docker-local',
      displayName: null,
      wid: '15551234567@c.us',
      whatsAppAccountId: 'docker-local',
      state: 'READY',
      readyAt: new Date('2026-06-16T12:00:00Z')
    });
    db.state.whatsAppSessions.push({
      id: 'missing-env',
      displayName: 'Missing env',
      wid: '15551234567@c.us',
      whatsAppAccountId: 'wa-missing-env',
      state: 'READY',
      readyAt: new Date('2026-06-16T12:00:00Z')
    });
    db.state.runtimeBindings.push({
      id: 'bot-a',
      whatsAppSessionId: 'account-a',
      whatsAppAccountId: 'wa-account-a',
      displayName: 'Support bot',
      envFile: '.env.bot-a',
      appPort: 3210,
      appBaseUrl: 'http://localhost:3210'
    });
    db.state.runtimeBindings.push({
      id: 'operator-console',
      whatsAppSessionId: 'operator-console',
      whatsAppAccountId: 'operator-console',
      displayName: null,
      envFile: null,
      appPort: null,
      appBaseUrl: null
    });
    db.state.runtimeBindings.push({
      id: 'docker-local',
      whatsAppSessionId: 'docker-local',
      whatsAppAccountId: 'docker-local',
      displayName: null,
      envFile: null,
      appPort: null,
      appBaseUrl: null
    });
    db.state.runtimeBindings.push({
      id: 'bot-missing-env',
      whatsAppSessionId: 'missing-env',
      whatsAppAccountId: 'wa-missing-env',
      displayName: 'Missing env bot',
      envFile: '.env.bot-missing',
      appPort: 3220,
      appBaseUrl: 'http://localhost:3220'
    });
    const { accountRuntimes } = fixtureInstances({
      db,
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=bot-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3210\nAPP_BASE_URL=http://localhost:3210\n',
      healthResponding: async (input) => input.port === 3210
    });

    const state = await accountRuntimes.containerRuntimeState();

    expect(state).toMatchObject({
      runtime: 'docker-compose',
      counts: { total: 1, configured: 1, running: 1 },
      accounts: [{
        whatsAppAccountId: 'wa-account-a',
        label: 'Support',
        formattedPhoneNumber: '+15551234567',
        wid: '15551234567@c.us',
        runtime: {
          runtimeBindingId: 'bot-a',
          runtimeBindingDisplayName: 'Support bot',
          envFile: '.env.bot-a',
          appBaseUrl: 'http://localhost:3210',
          status: 'running',
          settings: {
            startOnOperatorConsoleBoot: false
          },
          bot: {
            running: true,
            managed: false
          }
        }
      }]
    });
    expect(state.accounts.map((account) => account.whatsAppAccountId)).toEqual(['wa-account-a']);
  });

  it('starts named bots against shared Compose infrastructure', async () => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=bot-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.startBot('.env.bot-a');
    await waitFor(() => commands.length === 2);

    expect(commands.map((command) => command.args)).toEqual([
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', '--profile', 'tools', 'run', '--rm', 'migrate'],
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', 'up', '-d', '--build', '--force-recreate', 'bot']
    ]);
    await expect(accountRuntimes.runtimeState('.env.bot-a')).resolves.toMatchObject({
      bot: {
        lifecycle: {
          action: 'start',
          status: 'succeeded',
          phase: 'container'
        }
      }
    });
  });

  it('keeps lifecycle actions available in production release mode', async () => {
    stubManagedRuntimeRelease('production');
    const commands: Array<{ command: string; args: string[] }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      spawnProcess: recordingSpawn(commands)
    });

    await expect(accountRuntimes.launcherState()).resolves.toMatchObject({
      launcher: { lifecycleActionsAvailable: true }
    });
    await expect(accountRuntimes.containerRuntimeState()).resolves.toMatchObject({
      lifecycleActionsAvailable: true
    });
    expect(commands).toHaveLength(0);
  });

  it('fails closed when production lifecycle has no host broker', async () => {
    stubManagedRuntimeRelease('production');
    const commands: Array<{ command: string; args: string[] }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      spawnProcess: recordingSpawn(commands)
    });

    await expect(accountRuntimes.startBot('.env.bot-a'))
      .rejects.toThrow('Production account lifecycle requires the host lifecycle broker');
    expect(commands).toHaveLength(0);
  });

  it('puts the previous always-on intent back when a broker start or restart fails', async () => {
    const db = fakeDb();
    db.state.runtimeBindings.push({
      id: 'binding-a', whatsAppSessionId: 'session-a', whatsAppAccountId: 'account-a',
      envFile: '.env.bot-a', appPort: 3210, appBaseUrl: 'http://wabp-binding-a-bot:3210',
      autoRecoverEnabled: false, desiredRunning: false
    });
    const seen: Array<{ action: string; desired: boolean | undefined }> = [];
    const broker: LifecycleBroker = {
      request: async (action, runtimeBindingId) => {
        seen.push({ action, desired: db.state.runtimeBindings[0]?.desiredRunning });
        if (action === 'status') {
          return { schemaVersion: 'topomare.wabp.lifecycle-result.v1', action, runtimeBindingId, requestId: 'test-request',
            status: 'succeeded', exitCode: 0, output: JSON.stringify({ schemaVersion: 1, runtimeBindingId, health: false, ready: false }) };
        }
        throw new Error('runtime start could not be prepared');
      }
    };
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a', db, lifecycleBroker: broker,
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      healthResponding: async () => false
    });
    await expect(accountRuntimes.startBot('.env.bot-a')).rejects.toThrow('could not be prepared');
    expect(db.state.runtimeBindings[0]).toMatchObject({ desiredRunning: false });
    await expect(accountRuntimes.restartBot('.env.bot-a')).rejects.toThrow('could not be prepared');
    expect(db.state.runtimeBindings[0]).toMatchObject({ desiredRunning: false });
    // The intent was recorded while the broker worked, as recovery needs.
    expect(seen.filter(({ action }) => action !== 'status').every(({ desired }) => desired === true)).toBe(true);
    db.state.runtimeBindings[0]!.desiredRunning = true;
    await expect(accountRuntimes.restartBot('.env.bot-a')).rejects.toThrow('could not be prepared');
    expect(db.state.runtimeBindings[0]).toMatchObject({ desiredRunning: true });
  });

  it('records always-on intent before broker start and stop actions', async () => {
    const db = fakeDb();
    db.state.runtimeBindings.push({
      id: 'binding-a', whatsAppSessionId: 'session-a', whatsAppAccountId: 'account-a',
      envFile: '.env.bot-a', appPort: 3210, appBaseUrl: 'http://wabp-binding-a-bot:3210',
      autoRecoverEnabled: false, desiredRunning: false
    });
    const calls: Array<{ action: string; desired: boolean | undefined }> = [];
    const broker: LifecycleBroker = {
      request: async (action, runtimeBindingId) => {
        calls.push({ action, desired: db.state.runtimeBindings[0]?.desiredRunning });
        return {
          schemaVersion: 'topomare.wabp.lifecycle-result.v1', action, runtimeBindingId,
          requestId: 'test-request', status: 'succeeded', exitCode: 0,
          output: action === 'status' ? JSON.stringify({ schemaVersion: 1, runtimeBindingId, health: false, ready: false }) : ''
        };
      }
    };
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a', db, lifecycleBroker: broker,
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      healthResponding: async () => false
    });
    await accountRuntimes.setAutoRecoverEnabled('.env.bot-a', true);
    expect(db.state.runtimeBindings[0]).toMatchObject({ autoRecoverEnabled: true, desiredRunning: false });
    await accountRuntimes.startBot('.env.bot-a');
    await accountRuntimes.stopBot('.env.bot-a');
    expect(calls.filter(({ action }) => action !== 'status')).toEqual([
      { action: 'start', desired: true }, { action: 'stop', desired: false }
    ]);
  });

  it('saves the boot flag to the env file with the settings, so a console start after the save is not refused', async () => {
    const db = fakeDb();
    db.state.runtimeBindings.push({
      id: 'binding-a', whatsAppSessionId: 'session-a', whatsAppAccountId: 'account-a',
      envFile: '.env.bot-a', appPort: 3210, appBaseUrl: 'http://wabp-binding-a-bot:3210',
      autoRecoverEnabled: false, desiredRunning: false
    });
    const actions: string[] = [];
    const broker: LifecycleBroker = {
      request: async (action, runtimeBindingId) => {
        actions.push(action);
        return { schemaVersion: 'topomare.wabp.lifecycle-result.v1', action, runtimeBindingId, requestId: 'test-request',
          status: 'succeeded', exitCode: 0,
          output: action === 'status' ? JSON.stringify({ schemaVersion: 1, runtimeBindingId, health: false, ready: false }) : '' };
      }
    };
    const { accountRuntimes, repoRoot } = fixtureInstances({
      envFile: '.env.bot-a', db, lifecycleBroker: broker,
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n'
        + 'START_ON_OPERATOR_CONSOLE_BOOT="false"\n',
      healthResponding: async () => false
    });

    await accountRuntimes.saveSettings('.env.bot-a', {
      enableWhatsappRuntime: true,
      startOnOperatorConsoleBoot: true,
      waLinkMethod: 'qr',
      waPairingPhoneNumber: '',
      waPairingCodeShowNotification: true,
      waPairingCodeIntervalMs: 180000
    });

    expect(db.state.runtimeBindingConfig?.configJson).toMatchObject({ START_ON_OPERATOR_CONSOLE_BOOT: true });
    expect(readEnvMap(path.join(repoRoot, '.env.bot-a'), '').START_ON_OPERATOR_CONSOLE_BOOT).toBe('true');
    await accountRuntimes.startBot('.env.bot-a');
    expect(actions.filter((action) => action !== 'status')).toEqual(['start']);
  });

  it('refuses a console start or restart while the env and RuntimeBindingConfig row disagree on role keys', async () => {
    const db = fakeDb({
      runtimeBindingConfig: {
        configJson: { TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '', START_ON_OPERATOR_CONSOLE_BOOT: true },
        updatedAt: new Date('2026-11-30T15:00:00Z'), importedFromEnvAt: null
      }
    });
    db.state.runtimeBindings.push({
      id: 'binding-a', whatsAppSessionId: 'session-a', whatsAppAccountId: 'account-a',
      envFile: '.env.bot-a', appPort: 3210, appBaseUrl: 'http://wabp-binding-a-bot:3210',
      autoRecoverEnabled: false, desiredRunning: false
    });
    const actions: string[] = [];
    const broker: LifecycleBroker = {
      request: async (action, runtimeBindingId) => {
        actions.push(action);
        return { schemaVersion: 'topomare.wabp.lifecycle-result.v1', action, runtimeBindingId, requestId: 'test-request',
          status: 'succeeded', exitCode: 0,
          output: action === 'status' ? JSON.stringify({ schemaVersion: 1, runtimeBindingId, health: false, ready: false }) : '' };
      }
    };
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a', db, lifecycleBroker: broker,
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n'
        + 'START_ON_OPERATOR_CONSOLE_BOOT=false\nTOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=/run/wabp-topomare-mfa/runtime-release-receipt.json\n',
      healthResponding: async () => false
    });
    await expect(accountRuntimes.startBot('.env.bot-a'))
      .rejects.toThrow('disagree on START_ON_OPERATOR_CONSOLE_BOOT, TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE');
    await expect(accountRuntimes.restartBot('.env.bot-a')).rejects.toThrow('RuntimeBindingConfig row disagree');
    expect(actions.filter((action) => action !== 'status')).toEqual([]);
    expect(db.state.runtimeBindings[0]?.desiredRunning).toBe(false);
  });

  it('restores only a runtime it started, including after a console restart or a failed stop', async () => {
    const db = fakeDb();
    const binding = { id: 'binding-a', whatsAppSessionId: 'session-a', whatsAppAccountId: 'account-a',
      envFile: '.env.bot-a', appPort: 3210, appBaseUrl: 'http://localhost:3210', desiredRunning: false };
    db.state.runtimeBindings.push(binding);
    db.compatibilitySettings.set(TARGET_KEY, [{ sessionId: 'session-a', label: 'Test', designated: true }]);
    db.compatibilitySettings.set(LEASE_KEY, { owner: 'check', until: Date.now() + 120_000 });
    const controller = new AbortController();
    const actions: string[] = [];
    let running = false;
    let failStop = false;
    let failStart = false;
    const broker: LifecycleBroker = { async request(action, runtimeBindingId) {
      expect(binding.desiredRunning).toBe(false);
      expect(db.compatibilitySettings.has(TEMPORARY_RUNTIME_KEY)).toBe(true);
      actions.push(action);
      if (action === 'stop' && failStop) throw new Error('stop interrupted');
      running = action === 'start';
      if (running && failStart) throw new Error('start response lost');
      return { schemaVersion: 'topomare.wabp.lifecycle-result.v1', action, runtimeBindingId,
        requestId: 'test', status: 'succeeded', exitCode: 0, output: '' };
    } };
    const ready = vi.spyOn(bridge, 'fetchRuntimeBridgeStatus').mockResolvedValue({
      whatsappReady: true, state: 'ready'
    } as Awaited<ReturnType<typeof bridge.fetchRuntimeBridgeStatus>>);
    const setup = () => fixtureInstances({ db, envFile: binding.envFile, lifecycleBroker: broker,
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nAPP_BASE_URL=http://localhost:3210\n',
      healthResponding: async ({ port }) => port === binding.appPort && running }).accountRuntimes;
    try {
      const service = setup();
      await service.prepareCompatibilityRuntime('session-a', 'check', controller.signal);
      expect(ready).toHaveBeenCalledOnce();
      await service.restoreCompatibilityRuntime('session-a', 'different-owner');
      expect(actions).toEqual(['start']);
      const replacement = setup();
      failStop = true;
      await expect(replacement.restoreCompatibilityRuntime('session-a', 'check')).rejects.toThrow('stop interrupted');
      expect(db.compatibilitySettings.has(TEMPORARY_RUNTIME_KEY)).toBe(true);
      failStop = false;
      await replacement.restoreCompatibilityRuntime('session-a', 'check');
      expect(running).toBe(false);
      expect(db.compatibilitySettings.has(TEMPORARY_RUNTIME_KEY)).toBe(false);
      running = true;
      await service.prepareCompatibilityRuntime('session-a', 'check', controller.signal);
      await service.restoreCompatibilityRuntime('session-a', 'check');
      expect(actions).toEqual(['start', 'stop', 'stop']);
      running = false;
      failStart = true;
      await expect(service.prepareCompatibilityRuntime('session-a', 'check', controller.signal)).rejects.toThrow('start response lost');
      await replacement.restoreCompatibilityRuntime('session-a', 'check');
      expect(running).toBe(false);
      failStart = false;
      await service.prepareCompatibilityRuntime('session-a', 'check', controller.signal);
      await service.stopBot(binding.envFile);
      await replacement.restoreCompatibilityRuntime('session-a', 'check');
      expect(actions.slice(-2)).toEqual(['start', 'stop']);
      await service.prepareCompatibilityRuntime('session-a', 'check', controller.signal);
      await service.startBot(binding.envFile);
      await service.restoreCompatibilityRuntime('session-a', 'check');
      expect(binding.desiredRunning).toBe(true);
      expect(running).toBe(true);
      expect(actions).toEqual(['start', 'stop', 'stop', 'start', 'stop', 'start', 'stop', 'start']);
    } finally { ready.mockRestore(); }
  });

  it('launches named release runtimes only from the attested immutable image', async () => {
    stubManagedRuntimeRelease();
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.startBot('.env.bot-a');
    await waitFor(() => commands.length === 2);

    expect(commands.map((command) => command.args)).toEqual([
      [
        'compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.production.yml', '-f', 'docker-compose.external-infra.yml',
        '--env-file', '.env.bot-a', '-p', 'wa-bot-binding-a', '--profile', 'tools',
        'up', '--no-build', '--pull', 'never', '--abort-on-container-exit',
        '--exit-code-from', 'migrate', '--no-deps', '--force-recreate', 'migrate'
      ],
      [
        'compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.production.yml', '-f', 'docker-compose.external-infra.yml',
        '--env-file', '.env.bot-a', '-p', 'wa-bot-binding-a',
        'up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bot'
      ]
    ]);
    expect(commands[1]?.env).toMatchObject({
      WABP_MANAGED_RUNTIME_LAUNCH_MODE: 'release',
      WABP_RELEASE_MODE: 'local-rehearsal',
      WABP_RELEASE_SOURCE_COMMIT: RELEASE_SOURCE_COMMIT,
      WABP_RELEASE_IMAGE_MANIFEST_SHA256: RELEASE_MANIFEST_SHA256,
      WABP_APPLICATION_IMAGE: RELEASE_APPLICATION_IMAGE,
      WABP_OPERATOR_CONSOLE_IMAGE: RELEASE_CONSOLE_IMAGE,
      BOT_ENV_FILE: '.env.bot-a',
      COMPOSE_PROJECT_NAME: 'wa-bot-binding-a',
      WHATSAPP_SESSION_ID: 'session-a',
      RUNTIME_BINDING_ID: 'binding-a',
      WHATSAPP_ACCOUNT_ID: 'account-a',
      WABP_BOT_NETWORK_ALIAS: 'wabp-binding-a-bot',
      APP_BASE_URL: 'http://wabp-binding-a-bot:3210'
    });
  });

  it('keeps receiver-only MFA files on the selected account runtime when process env names a sender', async () => {
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const senderValues = {
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '1002',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '/run/operator-secrets/sender-bearer',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: '/run/operator-secrets/sender-fingerprint',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: '/run/operator-evidence/sender-receipt.json',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json'
    } as const;
    for (const [name, value] of Object.entries(senderValues)) vi.stubEnv(name, value);
    const senderEnv = [
      'WHATSAPP_SESSION_ID=session-sender',
      'RUNTIME_BINDING_ID=binding-sender',
      'WHATSAPP_ACCOUNT_ID=account-sender',
      'APP_PORT=3220',
      'ACCOUNT_RUNTIME_HOST_PORT=3220',
      'APP_BASE_URL=http://localhost:3220',
      ...Object.entries(senderValues).map(([name, value]) => `${name}=${value}`),
      ''
    ].join('\n');
    const { accountRuntimes, repoRoot } = fixtureInstances({
      envFile: '.env.sender',
      envText: senderEnv,
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });
    writeFileSync(path.join(repoRoot, '.env.other'), [
      'WHATSAPP_SESSION_ID=session-other',
      'RUNTIME_BINDING_ID=binding-other',
      'WHATSAPP_ACCOUNT_ID=account-other',
      'APP_PORT=3221',
      'ACCOUNT_RUNTIME_HOST_PORT=3221',
      'APP_BASE_URL=http://localhost:3221',
      ''
    ].join('\n'), 'utf8');

    await accountRuntimes.restartBot('.env.sender');
    await waitFor(() => commands.length === 1);
    await accountRuntimes.restartBot('.env.other');
    await waitFor(() => commands.length === 2);

    expect(commands[0]?.env).toMatchObject(senderValues);
    for (const name of Object.keys(senderValues)) {
      expect(commands[1]?.env?.[name]).toBe('');
    }
  });

  it('translates selected production host-bind metadata into the child release environment', async () => {
    stubManagedRuntimeRelease();
    vi.stubEnv('BOT_ENV_FILE', '.env.bot-a');
    vi.stubEnv('PIWIGO_WABP_CONFIG_GID', '1001');
    vi.stubEnv('WABP_RUNTIME_PIWIGO_WABP_CONFIG_DIR', '/host/piwigo-config');
    const runtimeValues = {
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '1002',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE: '/host/mfa/bearer-token',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE: '/host/mfa/fingerprint-key',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE: '/host/mfa/runtime-receipt.json',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
      TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
      TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
      TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
      TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
      TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
      TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500'
    } as const;
    for (const [name, value] of Object.entries(runtimeValues)) {
      vi.stubEnv(`WABP_RUNTIME_${name}`, value);
    }
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: [
        'WHATSAPP_SESSION_ID=session-a',
        'RUNTIME_BINDING_ID=binding-a',
        'WHATSAPP_ACCOUNT_ID=account-a',
        'APP_PORT=3210',
        'ACCOUNT_RUNTIME_HOST_PORT=3210',
        'WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot',
        'APP_BASE_URL=http://wabp-binding-a-bot:3210',
        'PIWIGO_WABP_CONFIG_DIR=/run/piwigo-wabp',
        'PIWIGO_WABP_CONFIG_GID=1001',
        ''
      ].join('\n'),
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.restartBot('.env.bot-a');
    await waitFor(() => commands.length === 1);

    expect(commands[0]?.env).toMatchObject({
      PIWIGO_WABP_CONFIG_DIR: '/host/piwigo-config',
      ...runtimeValues
    });
  });

  it('recreates release runtimes without a tag, pull, or build fallback', async () => {
    stubManagedRuntimeRelease();
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nWABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot\nAPP_BASE_URL=http://wabp-binding-a-bot:3210\n',
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.restartBot('.env.bot-a');
    await waitFor(() => commands.length === 1);

    expect(commands[0]?.args).toEqual([
      'compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.production.yml', '-f', 'docker-compose.external-infra.yml',
      '--env-file', '.env.bot-a', '-p', 'wa-bot-binding-a',
      'up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bot'
    ]);
    expect(commands[0]?.args).not.toContain('--build');
    expect(commands[0]?.env?.WABP_APPLICATION_IMAGE).toBe(RELEASE_APPLICATION_IMAGE);
  });

  it('fails closed on mutable, partial, or account-env release overrides', async () => {
    stubManagedRuntimeRelease();
    vi.stubEnv('WABP_APPLICATION_IMAGE', 'ghcr.io/batestinha/whatsapp-bot-platform:latest');
    const mutable = fixtureInstances({
      envFile: '.env.mutable',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\n',
      spawnProcess: recordingSpawn([])
    });
    await expect(mutable.accountRuntimes.restartBot('.env.mutable')).rejects.toThrow('not an immutable local-rehearsal release reference');

    stubManagedRuntimeRelease();
    const overriddenCommands: Array<{ command: string; args: string[] }> = [];
    const overridden = fixtureInstances({
      envFile: '.env.overridden',
      envText: 'WHATSAPP_SESSION_ID=session-b\nRUNTIME_BINDING_ID=binding-b\nWHATSAPP_ACCOUNT_ID=account-b\nWABP_APPLICATION_IMAGE=ghcr.io/attacker/image:latest\n',
      spawnProcess: recordingSpawn(overriddenCommands)
    });
    await expect(overridden.accountRuntimes.restartBot('.env.overridden')).rejects.toThrow('may not define release-owned WABP_APPLICATION_IMAGE');
    expect(overriddenCommands).toHaveLength(0);

    vi.stubEnv('WABP_MANAGED_RUNTIME_LAUNCH_MODE', 'development');
    vi.stubEnv('WABP_RELEASE_MODE', 'production');
    vi.stubEnv('WABP_RELEASE_SOURCE_COMMIT', '');
    vi.stubEnv('WABP_RELEASE_IMAGE_MANIFEST_SHA256', '');
    const partial = fixtureInstances({
      envFile: '.env.partial',
      envText: 'WHATSAPP_SESSION_ID=session-c\nRUNTIME_BINDING_ID=binding-c\nWHATSAPP_ACCOUNT_ID=account-c\n',
      spawnProcess: recordingSpawn([])
    });
    await expect(partial.accountRuntimes.restartBot('.env.partial')).rejects.toThrow('refuses partial release attestation');
  });

  it('rejects host application dependencies and Docker daemon routing overrides in release mode', async () => {
    stubManagedRuntimeRelease();
    const hostDependency = fixtureInstances({
      envFile: '.env.host-dependency',
      envText: 'WHATSAPP_SESSION_ID=session-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=account-a\nAPP_BASE_URL=http://host.docker.internal:3210\n',
      spawnProcess: recordingSpawn([])
    });
    await expect(hostDependency.accountRuntimes.restartBot('.env.host-dependency'))
      .rejects.toThrow('APP_BASE_URL may not depend on host endpoint');

    vi.unstubAllEnvs();
    stubManagedRuntimeRelease();
    vi.stubEnv('DOCKER_HOST', 'tcp://remote.example.test:2376');
    const remoteDaemon = fixtureInstances({
      envFile: '.env.remote-daemon',
      envText: 'WHATSAPP_SESSION_ID=session-b\nRUNTIME_BINDING_ID=binding-b\nWHATSAPP_ACCOUNT_ID=account-b\nAPP_BASE_URL=http://wabp-binding-b-bot:3210\n',
      spawnProcess: recordingSpawn([])
    });
    await expect(remoteDaemon.accountRuntimes.restartBot('.env.remote-daemon'))
      .rejects.toThrow('DOCKER_HOST');
  });

  it('interrupts an active Docker lifecycle command before stopping a bot', async () => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const signals: NodeJS.Signals[] = [];
    const spawnProcess: SpawnProcess = ((command: string, args: readonly string[] = []) => {
      const commandIndex = commands.length;
      const child = new EventEmitter() as ReturnType<NonNullable<SpawnProcess>>;
      Object.assign(child, {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        pid: 900000 + commandIndex,
        exitCode: null,
        signalCode: null,
        kill: (signal: NodeJS.Signals = 'SIGTERM') => {
          signals.push(signal);
          Object.assign(child, { signalCode: signal });
          queueMicrotask(() => child.emit('exit', null, signal));
          return true;
        }
      });
      commands.push({ command, args: [...args] });
      if (commandIndex > 0) {
        queueMicrotask(() => {
          Object.assign(child, { exitCode: 0 });
          child.emit('exit', 0, null);
        });
      }
      return child;
    }) as SpawnProcess;
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=bot-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      healthResponding: async () => false,
      spawnProcess
    });

    await accountRuntimes.startBot('.env.bot-a');
    await waitFor(() => commands.length === 1);
    await accountRuntimes.stopBot('.env.bot-a');
    await waitFor(() => commands.length === 2);

    expect(signals).toEqual(['SIGTERM']);
    expect(commands[1]?.args).toEqual([
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.external-infra.yml',
      '--env-file',
      '.env.bot-a',
      '-p',
      'wa-bot-bot-a',
      'stop',
      'bot'
    ]);
    await expect(accountRuntimes.runtimeState('.env.bot-a')).resolves.toMatchObject({
      bot: {
        lifecycle: {
          action: 'stop',
          status: 'succeeded',
          phase: 'container'
        }
      },
      logs: expect.stringContaining('Stopping active Docker lifecycle command migration before bot stop.')
    });
  });

  it('starts named runtimes with selected env file values overriding the console environment', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_SESSION_ID=docker-local\nRUNTIME_BINDING_ID=docker-local\nWHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    writeFileSync(path.join(repoRoot, '.env.bot-a'), [
      'WHATSAPP_SESSION_ID=account-a',
      'RUNTIME_BINDING_ID=binding-a',
      'WHATSAPP_ACCOUNT_ID=wa-account-a',
      'APP_PORT=3210',
      'ACCOUNT_RUNTIME_HOST_PORT=3210',
      'APP_BASE_URL=http://host.docker.internal:3210',
      'WA_LOCAL_AUTH_PATH=/app/data/wwebjs_auth/sessions/account-a'
    ].join('\n'), 'utf8');
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: fakeDb() as never,
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.startBot('.env.bot-a');
    await waitFor(() => commands.length === 2);

    expect(commands[0]?.args).toEqual([
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.external-infra.yml',
      '--env-file',
      '.env.bot-a',
      '-p',
      'wa-bot-binding-a',
      '--profile',
      'tools',
      'run',
      '--rm',
      'migrate'
    ]);
    expect(commands[1]?.args).toEqual([
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.external-infra.yml',
      '--env-file',
      '.env.bot-a',
      '-p',
      'wa-bot-binding-a',
      'up',
      '-d',
      '--build',
      '--force-recreate',
      'bot'
    ]);
    expect(commands[0]?.env).toMatchObject({
      COMPOSE_INFRA_MODE: 'external',
      DATABASE_URL: 'postgresql://wa_bot:wa_bot@wabp-whatsapp-bot-platform-postgres:5432/wa_bot?schema=public',
      WHATSAPP_SESSION_ID: 'account-a',
      RUNTIME_BINDING_ID: 'binding-a',
      WHATSAPP_ACCOUNT_ID: 'wa-account-a',
      APP_PORT: '3210',
      ACCOUNT_RUNTIME_HOST_PORT: '3210',
      APP_BASE_URL: 'http://host.docker.internal:3210',
      WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth/sessions/account-a'
    });
    expect(commands[0]?.env?.REDIS_URL).toContain('wabp-whatsapp-bot-platform-redis');
  });

  it('recreates runtime bot containers so env file changes apply', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    writeFileSync(path.join(repoRoot, '.env.bot-a'), 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3210\nACCOUNT_RUNTIME_HOST_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\n', 'utf8');
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: fakeDb() as never,
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.restartBot('.env.bot-a');
    await waitFor(() => commands.length === 1);

    expect(commands[0]).toMatchObject({
      command: DOCKER_COMMAND,
      args: [
        'compose',
        '-f',
        'docker-compose.yml',
        '-f',
        'docker-compose.external-infra.yml',
        '--env-file',
        '.env.bot-a',
        '-p',
        'wa-bot-binding-a',
        'up',
        '-d',
        '--build',
        '--force-recreate',
        'bot'
      ],
      env: expect.objectContaining({
        COMPOSE_INFRA_MODE: 'external',
        WHATSAPP_SESSION_ID: 'account-a',
        RUNTIME_BINDING_ID: 'binding-a',
        ACCOUNT_RUNTIME_HOST_PORT: '3210',
        DATABASE_URL: 'postgresql://wa_bot:wa_bot@wabp-whatsapp-bot-platform-postgres:5432/wa_bot?schema=public'
      })
    });
    await expect(accountRuntimes.runtimeState('.env.bot-a')).resolves.toMatchObject({
      bot: {
        lifecycle: {
          action: 'restart',
          status: 'succeeded',
          phase: 'container'
        }
      }
    });
  });

  it('recycles plugin runtimes with the current image and waits for process health', async () => {
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    let healthProbes = 0;
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\n',
      healthResponding: async () => {
        healthProbes += 1;
        return healthProbes >= 4;
      },
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.recycleBotRuntime('.env.bot-a', {
      composeStopTimeoutSeconds: 45,
      healthTimeoutMs: 100,
      healthPollIntervalMs: 1
    });

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      command: DOCKER_COMMAND,
      args: [
        'compose',
        '-f',
        'docker-compose.yml',
        '-f',
        'docker-compose.external-infra.yml',
        '--env-file',
        '.env.bot-a',
        '-p',
        'wa-bot-binding-a',
        'restart',
        '--timeout',
        '45',
        'bot'
      ]
    });
    expect(commands[0]?.args).not.toContain('--build');
    expect(commands[0]?.args).not.toContain('--force-recreate');
    expect(healthProbes).toBeGreaterThanOrEqual(4);
    await expect(accountRuntimes.runtimeState('.env.bot-a')).resolves.toMatchObject({
      bot: {
        lifecycle: {
          action: 'restart',
          status: 'succeeded',
          phase: 'container'
        }
      },
      logs: expect.stringContaining('Recycled plugin runtime is healthy')
    });
  });

  it('reports a failed plugin-runtime recycle when process health does not recover', async () => {
    const commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\n',
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });

    await expect(accountRuntimes.recycleBotRuntime('.env.bot-a', {
      healthTimeoutMs: 5,
      healthPollIntervalMs: 1
    })).rejects.toThrow('Timed out waiting 5ms for recycled plugin runtime binding-a to answer /health.');

    expect(commands).toHaveLength(1);
    await expect(accountRuntimes.runtimeState('.env.bot-a')).resolves.toMatchObject({
      bot: {
        lifecycle: {
          action: 'restart',
          status: 'failed',
          phase: 'readiness',
          message: expect.stringContaining('Timed out waiting 5ms')
        }
      }
    });
  });

  it('skips local Compose infrastructure in external mode', async () => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: [
        'COMPOSE_INFRA_MODE=external',
        'DATABASE_URL=postgresql://wa_bot:wa_bot@db.example.test:5432/wa_bot?schema=public',
        'REDIS_URL=redis://redis.example.test:6379',
        'WHATSAPP_SESSION_ID=account-a',
        'RUNTIME_BINDING_ID=bot-a',
        'WHATSAPP_ACCOUNT_ID=wa-account-a',
        'APP_PORT=3000',
        'APP_BASE_URL=http://localhost:3000'
      ].join('\n'),
      healthResponding: async () => false,
      spawnProcess: recordingSpawn(commands)
    });

    await accountRuntimes.startBot('.env.bot-a');
    await waitFor(() => commands.length === 2);
    const state = await accountRuntimes.runtimeState('.env.bot-a');

    expect(state.composeInfraMode).toBe('external');
    expect(commands.map((command) => command.args)).toEqual([
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', '--profile', 'tools', 'run', '--rm', 'migrate'],
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '--env-file', '.env.bot-a', '-p', 'wa-bot-bot-a', 'up', '-d', '--build', '--force-recreate', 'bot']
    ]);
    expect(state.logs).toContain('Skipping local Docker infrastructure services');
  });

  it('protects stored history before a runtime can be stopped or deleted', async () => {
    const repoRoot = makeTempDir();
    const envPath = path.join(repoRoot, '.env.bot-a');
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\n', 'utf8');
    writeFileSync(envPath, 'WHATSAPP_ACCOUNT_ID=bot-a\nWHATSAPP_SESSION_ID=bot-a\nRUNTIME_BINDING_ID=bot-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\n', 'utf8');
    const db = fakeDb();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    db.whatsAppAccount.findFirst.mockResolvedValueOnce({ id: 'bot-a' } as never);
    const stop = vi.spyOn(accountRuntimes, 'stopBot');
    await expect(accountRuntimes.deleteRuntime('.env.bot-a', { stopRunningRuntime: true }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(stop).not.toHaveBeenCalled();
    expect(existsSync(envPath)).toBe(true);
    expect(db.state.deletedRuntimeBindingIds).toEqual([]);
  });

  it('deletes named account env files even when no DB row exists', async () => {
    const repoRoot = makeTempDir();
    const envPath = path.join(repoRoot, '.env.bot-a');
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\n', 'utf8');
    writeFileSync(envPath, 'WHATSAPP_ACCOUNT_ID=bot-a\nWHATSAPP_SESSION_ID=bot-a\nRUNTIME_BINDING_ID=bot-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\n', 'utf8');
    const db = fakeDb();
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.deleteRuntime('.env.bot-a')).resolves.toMatchObject({
      envFile: '.env.bot-a',
      whatsAppAccountId: 'bot-a',
      deleted: true
    });

    expect(existsSync(envPath)).toBe(false);
    expect(db.state.deletedRuntimeBindingIds).toEqual(['bot-a']);
    await expect(accountRuntimes.launcherState()).resolves.toMatchObject({
      runtimes: []
    });
  });

  it('rejects root env deletion because root env is not a bot', async () => {
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n'
    });

    await expect(accountRuntimes.deleteRuntime('.env')).rejects.toThrow('Unknown bot env file: .env');
  });

  it('deletes named bot env files when forgetting a WhatsApp account', async () => {
    const repoRoot = makeTempDir();
    const envPath = path.join(repoRoot, '.env.bot-a');
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    writeFileSync(envPath, [
      'WHATSAPP_SESSION_ID=account-a',
      'RUNTIME_BINDING_ID=bot-a',
      'WHATSAPP_ACCOUNT_ID=wa-account-a',
      'APP_PORT=3000',
      'APP_BASE_URL=http://bot:3000',
      'START_ON_OPERATOR_CONSOLE_BOOT=true'
    ].join('\n'), 'utf8');
    const db = fakeDb();
    db.state.whatsAppSessions.push({ id: 'account-a', displayName: null, wid: null, state: 'DISCONNECTED' });
    db.state.runtimeBindings.push({ id: 'bot-a', whatsAppSessionId: 'account-a', whatsAppAccountId: 'wa-account-a', envFile: '.env.bot-a' });
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.deleteSessionBindings('account-a')).resolves.toEqual({
      whatsAppSessionId: 'account-a',
      deletedBindings: 1,
      deletedEnvFiles: ['.env.bot-a']
    });

    expect(existsSync(envPath)).toBe(false);
    expect(db.state.deletedRuntimeBindingIds).toEqual(['bot-a']);
    db.state.whatsAppSessions = [];
    await expect(accountRuntimes.launcherState()).resolves.toMatchObject({
      sessions: []
    });
  });

  it('deletes WhatsApp sessions remembered before provider logout detached them from an account', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    const db = fakeDb({
      whatsAppAccounts: [{
        id: 'wa-account-a',
        displayName: 'Support WA',
        phoneNumber: '351111111111',
        wid: '351111111111@c.us'
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'session-a',
      displayName: null,
      wid: null,
      state: 'UNLINKED',
      whatsAppAccountId: null
    });
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.deleteWhatsAppAccount('wa-account-a', {
      confirm: true,
      whatsAppSessionIds: ['session-a']
    })).resolves.toMatchObject({
      whatsAppAccountId: 'wa-account-a',
      deleted: true,
      deletedSessionIds: ['session-a']
    });

    expect(db.state.whatsAppAccounts).toEqual([]);
    expect(db.state.whatsAppSessions).toEqual([]);
  });

  it('preserves shared profiles and units before deleting their creating account', async () => {
    const db = fakeDb({ whatsAppAccounts: [{ id: 'creator', displayName: 'Creator' }] });
    const check = (found: boolean) => vi.fn(async () => found ? { name: 'Shared record' } : null);
    Object.assign(db, { botSetting: { findUnique: async () => ({ valueJson: { enabled: true } }) },
      botProfile: { findFirst: check(true) }, unit: { findFirst: check(false) }, $queryRaw: vi.fn(async () => []) });
    const service = new OperatorConsoleAccountRuntimeService(loadOperatorConsoleConfig({ repoRoot: makeTempDir(),
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv }), { db: db as never });
    await expect(service.checkAccountDeletion('creator')).rejects.toThrow('Bot Profile “Shared record”');
    Object.assign(db, { botProfile: { findFirst: check(false) }, unit: { findFirst: check(true) } });
    await expect(service.deleteWhatsAppAccount('creator', { confirm: true })).rejects.toThrow('group or community “Shared record”');
    expect(db.state.whatsAppAccounts).toHaveLength(1);
    expect(db.state.deletedRuntimeBindingIds).toEqual([]);
  });

  it('rejects account deletion before runtime or env mutation when MFA evidence exists', async () => {
    const repoRoot = makeTempDir();
    const envPath = path.join(repoRoot, '.env.bot-a');
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\n', 'utf8');
    writeFileSync(envPath, [
      'WHATSAPP_SESSION_ID=session-a',
      'RUNTIME_BINDING_ID=binding-a',
      'WHATSAPP_ACCOUNT_ID=wa-account-a',
      'APP_PORT=3220',
      'ACCOUNT_RUNTIME_HOST_PORT=3220'
    ].join('\n'), 'utf8');
    const db = fakeDb({
      whatsAppAccounts: [{ id: 'wa-account-a', displayName: 'MFA sender' }],
      mfaEvidenceAccountIds: ['wa-account-a']
    });
    db.state.whatsAppSessions.push({
      id: 'session-a',
      displayName: null,
      state: 'DISCONNECTED',
      whatsAppAccountId: 'wa-account-a'
    });
    db.state.runtimeBindings.push({
      id: 'binding-a',
      whatsAppSessionId: 'session-a',
      whatsAppAccountId: 'wa-account-a',
      envFile: '.env.bot-a',
      appPort: 3220
    });
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.deleteWhatsAppAccount('wa-account-a', { confirm: true }))
      .rejects.toThrow('durable Topomare MFA delivery evidence must be retained');

    expect(existsSync(envPath)).toBe(true);
    expect(db.state.deletedRuntimeBindingIds).toEqual([]);
    expect(db.state.whatsAppAccounts).toHaveLength(1);
    expect(db.state.whatsAppSessions).toHaveLength(1);
  });

  it('performs no account deletion side effects when plugin removal wins the lifecycle lock race', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://bot:3000\n', 'utf8');
    const db = fakeDb({
      whatsAppAccounts: [{ id: 'wa-account-a', displayName: 'Support WA' }],
      pluginInstallations: [{
        pluginId: 'official.poll-assistant',
        status: 'INSTALLED',
        packageManifestJson: { version: '0.1.0', coreApiRange: '>=0.1.0' }
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'session-a',
      displayName: 'Support WA',
      state: 'DISCONNECTED',
      whatsAppAccountId: 'wa-account-a'
    });
    let releaseLock!: () => void;
    let lockAttempted!: () => void;
    const lockAttempt = new Promise<void>((resolve) => { lockAttempted = resolve; });
    const holdLock = new Promise<void>((resolve) => { releaseLock = resolve; });
    db.$executeRaw.mockImplementationOnce(async () => {
      lockAttempted();
      await holdLock;
      return 1;
    });
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    const deletion = accountRuntimes.deleteWhatsAppAccount('wa-account-a', { confirm: true });
    await lockAttempt;
    Object.assign(db.state.pluginInstallations[0]!, {
      status: 'REMOVING',
      removalStateJson: {
        schemaVersion: 1,
        generation: 'removal-generation-1',
        requestedAt: new Date().toISOString(),
        purgeData: true,
        requiresOwnedDataAcks: true,
        force: false,
        disabledPlugins: ['official.poll-assistant'],
        accountIds: ['wa-account-a'],
        consumers: [],
        cleanup: { state: 'pending' },
        abandonedConsumers: [],
        target: { revision: 2, fingerprint: 'target-2' }
      }
    });
    releaseLock();

    await expect(deletion).rejects.toThrow('plugin removal is pending');
    expect(db.state.whatsAppAccounts).toHaveLength(1);
    expect(db.state.whatsAppSessions).toHaveLength(1);
  });

  it('restores missing named runtime env files from database bindings', async () => {
    const repoRoot = makeTempDir();
    const envFile = '.env.account-a-wa';
    const envPath = path.join(repoRoot, envFile);
    writeFileSync(path.join(repoRoot, '.env'), [
      'WHATSAPP_ACCOUNT_ID=docker-local',
      'APP_PORT=3000',
      'APP_BASE_URL=http://bot:3000',
      'PIWIGO_WABP_NETWORK=wabp-integration',
      'WABP_BOT_NETWORK_ALIAS=wabp-whatsapp-bot-platform-bot',
      'WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres',
      'WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis',
      'PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config',
      'PIWIGO_WABP_CONFIG_GID=1001',
      ''
    ].join('\n'), 'utf8');
    const db = fakeDb({
      runtimeBindingConfig: {
        configJson: {
          START_ON_OPERATOR_CONSOLE_BOOT: true,
          WA_LINK_METHOD: 'qr',
          WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth/sessions/account-a'
        },
        updatedAt: new Date('2026-06-16T10:00:00Z'),
        importedFromEnvAt: null
      }
    });
    db.state.whatsAppSessions.push({
      id: 'account-a',
      displayName: 'Account A',
      wid: '351111111111@c.us',
      state: 'READY',
      localAuthPath: '/app/data/wwebjs_auth/sessions/account-a'
    });
    db.state.runtimeBindings.push({
      id: 'binding-a',
      whatsAppSessionId: 'account-a',
      whatsAppAccountId: 'wa-account-a',
      envFile,
      appPort: 3210,
      appBaseUrl: 'http://host.docker.internal:3210'
    });
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.restoreMissingRuntimeBindingEnvFiles()).resolves.toBe(1);

    expect(readFileSync(envPath, 'utf8')).toContain('WHATSAPP_SESSION_ID=account-a');
    expect(readFileSync(envPath, 'utf8')).toContain('RUNTIME_BINDING_ID=binding-a');
    expect(readFileSync(envPath, 'utf8')).toContain('COMPOSE_INFRA_MODE=external');
    expect(readFileSync(envPath, 'utf8')).toContain('wabp-whatsapp-bot-platform-postgres');
    expect(readFileSync(envPath, 'utf8')).toContain('REDIS_URL=redis://wabp-whatsapp-bot-platform-redis:6379');
    expect(readFileSync(envPath, 'utf8')).toContain('APP_PORT=3210');
    expect(readFileSync(envPath, 'utf8')).toContain('ACCOUNT_RUNTIME_HOST_PORT=3210');
    expect(readFileSync(envPath, 'utf8')).toContain('PIWIGO_WABP_NETWORK=wabp-integration');
    expect(readFileSync(envPath, 'utf8')).toContain('WABP_BOT_NETWORK_ALIAS=wabp-binding-a-bot');
    expect(readFileSync(envPath, 'utf8')).toContain('WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres');
    expect(readFileSync(envPath, 'utf8')).toContain('WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis');
    expect(readFileSync(envPath, 'utf8')).toContain('PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config');
    expect(readFileSync(envPath, 'utf8')).toContain('PIWIGO_WABP_CONFIG_GID=1001');
    await expect(accountRuntimes.launcherState()).resolves.toMatchObject({
      runtimes: expect.arrayContaining([expect.objectContaining({ envFile })]),
      sessions: expect.arrayContaining([expect.objectContaining({ whatsAppSessionId: 'account-a' })])
    });
  });

  it('reconciles shared token and supplemental-group settings into existing named runtimes', async () => {
    const repoRoot = makeTempDir();
    const envFile = '.env.bot-a';
    const runtimeBindingConfig = {
      configJson: {
        WA_LINK_METHOD: 'qr',
        TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '1002',
        TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
        TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
        TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
        TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
        TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
        TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
        TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500'
      },
      updatedAt: new Date('2026-06-16T10:00:00Z'),
      importedFromEnvAt: new Date('2026-06-15T10:00:00Z')
    };
    writeFileSync(path.join(repoRoot, '.env.docker.example'), [
      'BOT_INTERNAL_ADMIN_TOKEN=example-token-must-not-be-used',
      'BOT_INTERNAL_ADMIN_TOKEN_FILE=/example/token.txt',
      'PIWIGO_WABP_CONFIG_DIR=/absolute/path/to/piwigo/local/config',
      'PIWIGO_WABP_CONFIG_GID=9999',
      ''
    ].join('\n'), 'utf8');
    writeFileSync(path.join(repoRoot, envFile), [
      'WHATSAPP_SESSION_ID=session-a',
      'RUNTIME_BINDING_ID=runtime-a',
      'WHATSAPP_ACCOUNT_ID=account-a',
      'APP_PORT=3210',
      'APP_BASE_URL=http://wabp-runtime-a-bot:3210',
      'WABP_BOT_NETWORK_ALIAS=wabp-runtime-a-bot',
      'PIWIGO_WABP_CONFIG_GID=2000',
      'TOPOMARE_MFA_WHATSAPP_CONFIG_GID=',
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE=',
      'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE=',
      'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE=',
      'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE=',
      'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE=',
      'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=',
      'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT=5',
      'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT=60',
      'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS=600',
      'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS=2500',
      ''
    ].join('\n'), 'utf8');
    vi.stubEnv('WABP_BOT_NETWORK_ALIAS', 'wabp-other-account-bot');
    vi.stubEnv('BOT_INTERNAL_ADMIN_TOKEN', '');
    vi.stubEnv('BOT_INTERNAL_ADMIN_TOKEN_FILE', '/run/piwigo-wabp/wabp-bot-admin-token.txt');
    vi.stubEnv('PIWIGO_WABP_CONFIG_DIR', '/var/lib/piwigo/local/config');
    vi.stubEnv('PIWIGO_WABP_CONFIG_GID', '1001');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const db = fakeDb({ runtimeBindingConfig });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: db as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.reconcileSharedRuntimeDeploymentEnvFiles()).resolves.toBe(1);

    const reconciled = readFileSync(path.join(repoRoot, envFile), 'utf8');
    expect(reconciled).toContain('WABP_BOT_NETWORK_ALIAS=wabp-runtime-a-bot');
    expect(reconciled).toContain('APP_BASE_URL=http://wabp-runtime-a-bot:3210');
    expect(reconciled).not.toContain('wabp-other-account-bot');
    expect(reconciled).toContain('BOT_INTERNAL_ADMIN_TOKEN=');
    expect(reconciled).not.toContain('example-token-must-not-be-used');
    expect(reconciled).toContain('BOT_INTERNAL_ADMIN_TOKEN_FILE=/run/piwigo-wabp/wabp-bot-admin-token.txt');
    expect(reconciled).toContain('PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config');
    expect(reconciled).toContain('PIWIGO_WABP_CONFIG_GID=1001');
    expect(reconciled).not.toContain('PIWIGO_WABP_CONFIG_GID=2000');
    expect(db.state.runtimeBindingConfig).toEqual(runtimeBindingConfig);
    await expect(accountRuntimes.reconcileSharedRuntimeDeploymentEnvFiles()).resolves.toBe(0);
    expect(db.state.runtimeBindingConfig).toEqual(runtimeBindingConfig);
  });

  it('rejects an invalid shared supplemental-group setting during reconciliation', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env.bot-a'), [
      'WHATSAPP_SESSION_ID=session-a',
      'RUNTIME_BINDING_ID=runtime-a',
      'WHATSAPP_ACCOUNT_ID=account-a',
      'APP_PORT=3210',
      'APP_BASE_URL=http://host.docker.internal:3210',
      ''
    ].join('\n'), 'utf8');
    vi.stubEnv('PIWIGO_WABP_CONFIG_GID', 'not-a-gid');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: fakeDb() as never,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.reconcileSharedRuntimeDeploymentEnvFiles())
      .rejects.toThrow('PIWIGO_WABP_CONFIG_GID must be a positive numeric group ID.');
  });

  it('blocks bot runtime start while the session linker owns the WhatsApp session', async () => {
    const { accountRuntimes } = fixtureInstances({
      envFile: '.env.bot-a',
      envText: 'WHATSAPP_SESSION_ID=account-a\nRUNTIME_BINDING_ID=binding-a\nWHATSAPP_ACCOUNT_ID=wa-account-a\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db: fakeDb({ whatsAppAccounts: [{ id: 'wa-account-a', displayName: null }] }),
      healthResponding: async () => false
    });
    accountRuntimes.setSessionLinkActiveChecker((sessionId) => sessionId === 'account-a');

    await expect(accountRuntimes.startBot('.env.bot-a')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('currently being linked')
    });
    const state = await accountRuntimes.runtimeState('.env.bot-a');

    expect(state.bot.running).toBe(false);
    expect(state.bot.exit).toMatchObject({
      task: 'session-link-check',
      reason: expect.stringContaining('currently being linked')
    });
    expect(state.bot.lifecycle).toMatchObject({
      action: 'start',
      status: 'blocked',
      phase: 'preflight',
      message: expect.stringContaining('currently being linked')
    });
    expect(state.logs).toContain('currently being linked');
  });

  it('creates empty WhatsApp sessions without creating a runtime binding', async () => {
    const db = fakeDb();
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db
    });

    await expect(accountRuntimes.createSession({
      whatsAppSessionId: 'account-b',
      whatsAppSessionDisplayName: 'Support WA'
    })).resolves.toBeUndefined();

    expect(db.state.whatsAppSessions).toEqual([
      {
        id: 'account-b',
        displayName: 'Support WA',
        localAuthPath: '/app/data/wwebjs_auth/sessions/account-b'
      }
    ]);
    expect(db.state.runtimeBindings).toEqual([]);
  });

  it('creates a stopped bot with a linked account after a WhatsApp account links', async () => {
    const db = fakeDb({
      whatsAppAccounts: [{
        id: 'wa-15551234567-c-us',
        identityId: 'identity-15551234567',
        displayName: null,
        wid: '15551234567@c.us',
        phoneNumber: '15551234567'
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'account-a',
      displayName: 'Support WA',
      wid: '15551234567@c.us',
      whatsAppAccountId: 'wa-15551234567-c-us',
      state: 'READY',
      readyAt: new Date('2026-07-01T11:00:00Z'),
      localAuthPath: '/app/data/wwebjs_auth/sessions/account-a'
    });
    const { accountRuntimes, repoRoot } = fixtureInstances({
      envText: [
        'WHATSAPP_ACCOUNT_ID=operator-console',
        'APP_PORT=3000',
        'APP_BASE_URL=http://localhost:3000',
        'PIWIGO_WABP_NETWORK=wabp-integration',
        'WABP_BOT_NETWORK_ALIAS=wabp-whatsapp-bot-platform-bot',
        'WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres',
        'WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis',
        'PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config',
        'PIWIGO_WABP_CONFIG_GID=1001',
        ''
      ].join('\n'),
      db,
      healthResponding: async () => false
    });

    // The existing runtime's container port differs from its published host port.
    writeFileSync(path.join(repoRoot, '.env.bot-existing'), [
      'WHATSAPP_SESSION_ID=existing-session', 'RUNTIME_BINDING_ID=existing-bot',
      'WHATSAPP_ACCOUNT_ID=existing-account', 'APP_PORT=3200',
      'ACCOUNT_RUNTIME_HOST_PORT=3220', 'APP_BASE_URL=http://wabp-existing-bot:3200', ''
    ].join('\n'));
    const state = await accountRuntimes.createBotForLinkedSession('account-a');

    expect(state).toMatchObject({
      envFile: '.env.bot-account-a',
      whatsAppSessionId: 'account-a',
      runtimeBindingId: 'bot-account-a',
      whatsAppAccountId: 'wa-15551234567-c-us',
      runtimeBindingDisplayName: 'Support WA',
      whatsAppAccountDisplayName: 'Support WA',
      bot: { running: false },
      settings: {
        enableWhatsappRuntime: true,
        startOnOperatorConsoleBoot: false,
        waLinkMethod: 'qr'
      }
    });
    expect(db.state.whatsAppAccounts).toEqual([expect.objectContaining({
      id: 'wa-15551234567-c-us',
      displayName: 'Support WA',
      wid: '15551234567@c.us'
    })]);
    expect(db.state.runtimeBindings).toEqual([expect.objectContaining({
      id: 'bot-account-a',
      whatsAppSessionId: 'account-a',
      whatsAppAccountId: 'wa-15551234567-c-us',
      displayName: 'Support WA',
      envFile: '.env.bot-account-a',
      appPort: 3221,
      appBaseUrl: 'http://wabp-bot-account-a-bot:3221'
    })]);
    expect(readFileSync(path.join(repoRoot, '.env'), 'utf8')).not.toContain('WHATSAPP_SESSION_ID=');
    const botEnv = readFileSync(path.join(repoRoot, '.env.bot-account-a'), 'utf8');
    expect(bindingConfigDrift(readEnvMap(path.join(repoRoot, '.env.bot-account-a'), ''), db.state.runtimeBindingConfig?.configJson)).toEqual([]);
    expect(botEnv).toContain('WHATSAPP_SESSION_ID=account-a');
    expect(botEnv).toContain('RUNTIME_BINDING_ID=bot-account-a');
    expect(botEnv).toContain('WHATSAPP_ACCOUNT_ID=wa-15551234567-c-us');
    expect(botEnv).toContain('APP_PORT=3221');
    expect(botEnv).toContain('ACCOUNT_RUNTIME_HOST_PORT=3221');
    expect(botEnv).toContain('PIWIGO_WABP_NETWORK=wabp-integration');
    expect(botEnv).toContain('WABP_BOT_NETWORK_ALIAS=wabp-bot-account-a-bot');
    expect(botEnv).toContain('WABP_POSTGRES_NETWORK_ALIAS=wabp-whatsapp-bot-platform-postgres');
    expect(botEnv).toContain('WABP_REDIS_NETWORK_ALIAS=wabp-whatsapp-bot-platform-redis');
    expect(botEnv).toContain('PIWIGO_WABP_CONFIG_DIR=/var/lib/piwigo/local/config');
    expect(botEnv).toContain('PIWIGO_WABP_CONFIG_GID=1001');
  });

  it('does not persist phone placeholders as linked account display names when creating a bot', async () => {
    const db = fakeDb({
      whatsAppAccounts: [{
        id: 'wa-account-a',
        identityId: 'identity-15551234567',
        displayName: null,
        wid: '15551234567@c.us',
        phoneNumber: '15551234567'
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'wa-link-phone-a',
      displayName: '+15551234567',
      wid: '15551234567@c.us',
      state: 'READY',
      readyAt: new Date('2026-07-01T11:00:00Z'),
      localAuthPath: '/app/data/wwebjs_auth/sessions/wa-link-phone-a',
      whatsAppAccountId: 'wa-account-a'
    });
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db,
      healthResponding: async () => false
    });

    const state = await accountRuntimes.createBotForLinkedSession('wa-link-phone-a');

    expect(state.runtimeBindingDisplayName).toBe('+15551234567');
    expect(state.whatsAppAccountDisplayName).toBe(null);
    expect(db.state.whatsAppAccounts).toEqual([expect.objectContaining({
      id: 'wa-account-a',
      displayName: null
    })]);
    expect(db.state.runtimeBindings).toEqual([expect.objectContaining({
      id: 'bot-wa-link-phone-a',
      displayName: '+15551234567'
    })]);
  });

  it('skips host ports with a responding stale runtime when creating a linked-session bot', async () => {
    const db = fakeDb({
      whatsAppAccounts: [{
        id: 'wa-15551234567-c-us',
        identityId: 'identity-15551234567',
        displayName: null,
        wid: '15551234567@c.us',
        phoneNumber: '15551234567'
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'account-a',
      displayName: 'Support WA',
      wid: '15551234567@c.us',
      whatsAppAccountId: 'wa-15551234567-c-us',
      state: 'READY',
      readyAt: new Date('2026-07-01T11:00:00Z'),
      localAuthPath: '/app/data/wwebjs_auth/sessions/account-a'
    });
    const probes: Array<{ host?: string; port: number }> = [];
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db,
      healthResponding: async (input) => {
        probes.push({ ...(input.host ? { host: input.host } : {}), port: input.port });
        return input.host === 'host.docker.internal' && input.port === 3220;
      }
    });

    const state = await accountRuntimes.createBotForLinkedSession('account-a');

    expect(state).toMatchObject({
      envFile: '.env.bot-account-a',
      appPort: 3221,
      appBaseUrl: 'http://wabp-bot-account-a-bot:3221'
    });
    expect(db.state.runtimeBindings).toEqual([expect.objectContaining({
      id: 'bot-account-a',
      appPort: 3221,
      appBaseUrl: 'http://wabp-bot-account-a-bot:3221'
    })]);
    expect(probes).toContainEqual({ host: 'host.docker.internal', port: 3220 });
  });

  it('rejects a linked session whose account lacks provider-verified identity evidence', async () => {
    const db = fakeDb({
      whatsAppAccounts: [{
        id: 'wa-account-a',
        identityId: null,
        displayName: 'Support WA',
        wid: '15551234567@c.us',
        phoneNumber: '15551234567'
      }]
    });
    db.state.whatsAppSessions.push({
      id: 'account-a',
      displayName: 'Support WA',
      wid: '15551234567@c.us',
      whatsAppAccountId: 'wa-account-a',
      state: 'READY',
      readyAt: new Date('2026-07-01T11:00:00Z'),
      localAuthPath: '/app/data/wwebjs_auth/sessions/account-a'
    });
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db,
      healthResponding: async () => false
    });

    await expect(accountRuntimes.createBotForLinkedSession('account-a')).rejects.toThrow(
      'not attached to a provider-verified WhatsApp account'
    );
    expect(db.state.runtimeBindings).toEqual([]);
  });

  it('rejects runtime bindings for missing reusable accounts', async () => {
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n',
      db: fakeDb()
    });

    await expect(accountRuntimes.createRuntime({
      whatsAppSessionId: 'account-b',
      whatsAppAccountId: 'missing-account',
      appPort: 3210,
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('WhatsApp account missing-account does not exist');
  });

  it('rejects duplicate instance ports, base URLs, auth paths, and Compose projects', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=docker-local\nWHATSAPP_SESSION_ID=docker-local\nRUNTIME_BINDING_ID=docker-local\nAPP_PORT=3000\nWA_LOCAL_AUTH_PATH=/app/data/wwebjs_auth/docker-local\n', 'utf8');
    writeFileSync(path.join(repoRoot, '.env.bot-a'), 'WHATSAPP_ACCOUNT_ID=bot-a\nWHATSAPP_SESSION_ID=bot-a\nRUNTIME_BINDING_ID=bot-a\nAPP_PORT=3210\nAPP_BASE_URL=http://host.docker.internal:3210\nWA_LOCAL_AUTH_PATH=/app/data/wwebjs_auth/bot-a\n', 'utf8');
    const config = loadOperatorConsoleConfig({
      repoRoot,
      env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
    });
    const accountRuntimes = new OperatorConsoleAccountRuntimeService(config, {
      db: fakeDb({
        whatsAppAccounts: [
          { id: 'bot-b', displayName: null },
          { id: 'bot-c', displayName: null },
          { id: 'bot-d', displayName: null },
          { id: 'bot a', displayName: null }
        ]
      }) as never
    });

    await expect(accountRuntimes.createRuntime({
      whatsAppAccountId: 'bot-b',
      appPort: 3210,
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('APP_PORT 3210 is already used');

    await expect(accountRuntimes.createRuntime({
      whatsAppAccountId: 'bot-c',
      appPort: 3220,
      appBaseUrl: 'http://host.docker.internal:3210',
      waLocalAuthPath: '/app/data/wwebjs_auth/bot-c',
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('APP_BASE_URL http://host.docker.internal:3210 is already used');

    await expect(accountRuntimes.createRuntime({
      whatsAppAccountId: 'bot-d',
      appPort: 3221,
      appBaseUrl: 'http://host.docker.internal:3221',
      waLocalAuthPath: '/app/data/wwebjs_auth/bot-a',
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('WA_LOCAL_AUTH_PATH /app/data/wwebjs_auth/bot-a is already used');

    await expect(accountRuntimes.createRuntime({
      whatsAppAccountId: 'bot a',
      runtimeBindingId: 'bot/a',
      envFile: '.env.bot-space',
      appPort: 3230,
      waLocalAuthPath: '/app/data/wwebjs_auth/bot-space',
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('Compose project wa-bot-bot-a is already used');
  });

  it('rejects explicit runtime ports with a responding stale runtime', async () => {
    const { accountRuntimes } = fixtureInstances({
      envText: 'WHATSAPP_ACCOUNT_ID=docker-local\nWHATSAPP_SESSION_ID=docker-local\nRUNTIME_BINDING_ID=docker-local\nAPP_PORT=3000\n',
      db: fakeDb({ whatsAppAccounts: [{ id: 'support', displayName: 'Support' }] }),
      healthResponding: async (input) => input.host === 'host.docker.internal' && input.port === 3210
    });

    await expect(accountRuntimes.createRuntime({
      whatsAppAccountId: 'support',
      appPort: 3210,
      settings: {
        enableWhatsappRuntime: false,
        startOnOperatorConsoleBoot: true,
        waLinkMethod: 'qr',
        waPairingPhoneNumber: '',
        waPairingCodeShowNotification: true,
        waPairingCodeIntervalMs: 180000
      }
    })).rejects.toThrow('APP_PORT 3210 already has a responding bot runtime on the host');
  });
});

// Build a configuration-only test contract. The archived plugin binaries and
// their old Core API requirement never enter the runtime loader.
function catalogContract(raw: unknown) {
  return { ...historicalListing(raw) as Record<string, unknown>, coreApiRange: PLUGIN_CORE_API_VERSION, dependencies: [] };
}

function fixture(input: {
  envText?: string;
  db?: ReturnType<typeof fakeDb>;
  runtimeBridgeTarget?: ((envFile?: string | undefined) => {
    whatsAppSessionId: string;
    runtimeBindingId: string;
    whatsAppAccountId: string;
    appBaseUrl: string;
    token: string;
  }) | undefined;
} = {}) {
  const repoRoot = makeTempDir();
  process.env.BOT_ENV_FILE = '.env.bot-a';
  writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n', 'utf8');
  writeFileSync(path.join(repoRoot, '.env.bot-a'), input.envText ?? 'WHATSAPP_SESSION_ID=docker-local\nRUNTIME_BINDING_ID=docker-local\nWHATSAPP_ACCOUNT_ID=docker-local\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n', 'utf8');
  const config = loadOperatorConsoleConfig({
    repoRoot,
    env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
  });
  const appConfig = parseAppConfigInput({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'docker-local',
    RUNTIME_BINDING_ID: 'docker-local',
    WHATSAPP_ACCOUNT_ID: 'docker-local',
    APP_HOST: '0.0.0.0',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    SECRET_ENCRYPTION_KEY: '0123456789abcdef',
    WAAPS_INDEX_URL: '',
    WAAPS_DISABLED: false,
    PLUGIN_SOURCE_INDEX_PATHS: []
  });
  const db = input.db ?? fakeDb();
  // These controls are from frozen pre-0.4 fixtures. Use their configuration
  // schemas directly. Current hosts refuse to execute the old archives.
  const manifests = [piwigoGalleryManifest, plannerManifest, weatherManifest];
  vi.spyOn(PluginRuntimeLoader.prototype, 'loadInstallation').mockImplementation(async installation => {
    const manifest = manifests.find(item => item.pluginId === installation.pluginId);
    if (!manifest) return undefined;
    const metadata = installation.packageManifestJson as Record<string, unknown>;
    return { plugin: { manifest: { ...manifest, ...metadata, configSchema: manifest.configSchema } } } as never;
  });
  const original = pluginRegistry.getPluginManifest;
  if (!vi.isMockFunction(original)) vi.spyOn(pluginRegistry, 'getPluginManifest').mockImplementation(id =>
    id === assistantManifest.pluginId ? assistantManifest : original(id));
  if (!db.state.runtimeBindings.some((binding) => binding.id === 'docker-local')) {
    db.state.runtimeBindings.push({
      id: 'docker-local',
      whatsAppSessionId: 'docker-local',
      whatsAppAccountId: 'docker-local',
      envFile: '.env.bot-a',
      appPort: 3000,
      appBaseUrl: 'http://localhost:3000'
    });
  }
  const service = new ControlCatalogService(config, db as never, appConfig, {
      // A plugin's configuration-changed action runs once settings are quiet (#333); tests need no quiet period.
      configurationActionQuietMs: 0,
      // Offline, deterministic saved-text translation: every locale receives the source wording.
      translationProvider: {
        name: 'test-copy',
        translateBatch: async ({ entries }) =>
          entries.map((entry) => ({ namespace: entry.namespace, key: entry.key, translated: entry.source }))
      },
      ...(input.runtimeBridgeTarget
        ? {
            operations: new OperatorConsoleOperationsService(db as never, appConfig, repoRoot, {
              runtimeBridgeTarget: input.runtimeBridgeTarget
            })
          }
        : {})
    });
  const get = service.getControlDescriptor.bind(service);
  vi.spyOn(service, 'getControlDescriptor').mockImplementation(async id => {
    const old = nlAssistantControls.find(item => item.id === id);
    if (!old || !('path' in old.storage) || !old.storage.path) return get(id);
    return { ...old, plane: 'plugin-profile-config', storage: { kind: 'plugin-profile-config', pluginId: assistantManifest.pluginId, path: old.storage.path } };
  });
  return {
    service,
    repoRoot
  };
}

function runtimeBridgeStatusFixture(): Record<string, unknown> {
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
    whatsAppSessionId: 'docker-local',
    runtimeBindingId: 'docker-local',
    whatsAppAccountId: 'docker-local',
    whatsappEnabled: true,
    whatsappReady: true,
    state: 'ready'
  };
}

function officialCatalogPackageWithControlPaths(packageDir: string, paths: string[]): Record<string, unknown> {
  const manifest = JSON.parse(readFileSync(path.resolve('.cache/official-plugin-tests', packageDir, 'wa-plugin.json'), 'utf8')) as Record<string, unknown>;
  const operatorConsole = manifest.operatorConsole as Record<string, unknown>;
  const selectedPaths = new Set(paths);
  operatorConsole.configPaths = paths;
  operatorConsole.controls = (operatorConsole.controls as Array<Record<string, unknown>> | undefined ?? [])
    .filter((control) => selectedPaths.has(String(control.path)));
  operatorConsole.internalConfigPaths = [];
  return manifest;
}

function pluginControlPathsByPlugin(controls: Awaited<ReturnType<ControlCatalogService['listControls']>>): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  for (const control of controls) {
    if (control.storage.kind !== 'plugin-profile-config') {
      continue;
    }
    const existing = paths.get(control.storage.pluginId) ?? [];
    existing.push(control.storage.path);
    paths.set(control.storage.pluginId, existing);
  }
  return paths;
}

function fixtureInstances(input: {
  envText: string;
  envFile?: string | undefined;
  db?: ReturnType<typeof fakeDb> | undefined;
  healthResponding?: ((input: { host?: string | undefined; port: number }) => Promise<boolean>) | undefined;
  spawnProcess?: SpawnProcess;
  lifecycleBroker?: LifecycleBroker;
}) {
  const repoRoot = makeTempDir();
  const envFile = input.envFile ?? '.env';
  if (envFile === '.env') {
    writeFileSync(path.join(repoRoot, '.env'), input.envText, 'utf8');
  } else {
    writeFileSync(path.join(repoRoot, '.env'), 'WHATSAPP_ACCOUNT_ID=operator-console\nAPP_PORT=3000\nAPP_BASE_URL=http://localhost:3000\n', 'utf8');
    writeFileSync(path.join(repoRoot, envFile), input.envText, 'utf8');
  }
  const config = loadOperatorConsoleConfig({
    repoRoot,
    env: { OPERATOR_CONSOLE_HOST: '127.0.0.1' } as NodeJS.ProcessEnv
  });
  return {
    accountRuntimes: new OperatorConsoleAccountRuntimeService(config, {
      db: (input.db ?? fakeDb()) as never,
      ...(input.healthResponding ? { healthResponding: input.healthResponding as never } : {}),
      ...(input.spawnProcess ? { spawnProcess: input.spawnProcess } : {}),
      ...(input.lifecycleBroker ? { lifecycleBroker: input.lifecycleBroker } : {})
    }),
    repoRoot
  };
}

function recordingSpawn(commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }>): SpawnProcess {
  return ((command: string, args: readonly string[] = [], options?: { env?: NodeJS.ProcessEnv }) => {
    const child = new EventEmitter() as ReturnType<NonNullable<SpawnProcess>>;
    Object.assign(child, {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      pid: 1000 + commands.length,
      exitCode: null,
      signalCode: null
    });
    commands.push({ command, args: [...args], ...(options?.env ? { env: options.env } : {}) });
    queueMicrotask(() => child.emit('exit', 0, null));
    return child;
  }) as SpawnProcess;
}

function stubManagedRuntimeRelease(mode: 'local-rehearsal' | 'production' = 'local-rehearsal'): void {
  vi.stubEnv('WABP_MANAGED_RUNTIME_LAUNCH_MODE', 'release');
  vi.stubEnv('WABP_RELEASE_MODE', mode);
  vi.stubEnv('WABP_RELEASE_SOURCE_COMMIT', RELEASE_SOURCE_COMMIT);
  vi.stubEnv('WABP_RELEASE_IMAGE_MANIFEST_SHA256', RELEASE_MANIFEST_SHA256);
  vi.stubEnv('WABP_APPLICATION_IMAGE', RELEASE_APPLICATION_IMAGE);
  vi.stubEnv('WABP_OPERATOR_CONSOLE_IMAGE', RELEASE_CONSOLE_IMAGE);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition.');
}

function fakeDb(seed: {
  scopeLocales?: Record<string, string> | undefined;
  runtimeBindingConfig?: { configJson: Record<string, unknown>; updatedAt: Date; importedFromEnvAt: Date | null } | null;
  runtimeSetting?: { valueJson: Record<string, unknown>; updatedAt: Date; importedFromEnvAt: Date | null } | null;
  globalRuntimeSetting?: { valueJson: Record<string, unknown>; updatedAt: Date; importedFromEnvAt: Date | null } | null;
  whatsAppAccounts?: Array<{
    id: string;
    identityId?: string | null | undefined;
    displayName: string | null;
    wid?: string | null | undefined;
    phoneNumber?: string | null | undefined;
    createdAt?: Date | undefined;
    updatedAt?: Date | undefined;
    phoneNumberVerifiedAt?: Date | null | undefined;
    lastReadyAt?: Date | null | undefined;
  }> | undefined;
  scopes?: Array<{ id: string; whatsAppAccountId: string | null; kind?: 'GROUP_BUNDLE' | 'GLOBAL'; parentProfileId?: string | null | undefined }> | undefined;
  groups?: Array<{
    id?: string | undefined;
    runtimeBindingId?: string | undefined;
    chatId: string;
    displayName: string;
    enrollmentStatus?: string | undefined;
    managementMode?: string | undefined;
    unitIds?: string[] | undefined;
    communityMetadata?: {
      linkedParentChatId?: string | null | undefined;
      isCommunity?: boolean | null | undefined;
      isCommunityAnnounce?: boolean | null | undefined;
    } | null | undefined;
    coverageGrant?: {
      enabled: boolean;
    } | null | undefined;
  }> | undefined;
  pluginInstallations?: Array<{
    pluginId: string;
    packageManifestJson: Record<string, unknown>;
    removalStateJson?: Record<string, unknown> | null | undefined;
    status?: string | undefined;
    installedAt?: Date | undefined;
  }> | undefined;
  pluginInstances?: Array<{
    pluginId: string;
    botProfileId: string;
    enabled: boolean;
    configJson: Record<string, unknown>;
    updatedAt: Date;
  }> | undefined;
  mfaEvidenceAccountIds?: string[] | undefined;
} = {}) {
  const compatibilitySettings = new Map<string, unknown>();
  const state: {
    runtimeBindingConfig: typeof seed.runtimeBindingConfig;
    runtimeSetting: typeof seed.runtimeSetting;
    /** Runtime settings written by key; `runtimeSetting` mirrors the latest write or the seed. */
    runtimeSettingsByKey: Map<string, NonNullable<typeof seed.runtimeSetting>>;
    globalRuntimeSetting: typeof seed.globalRuntimeSetting;
    botSetting?: { valueJson: unknown; updatedAt: Date } | undefined;
    whatsAppSessions: Array<{
      id: string;
      displayName: string | null;
      wid?: string | null | undefined;
      state?: string | null | undefined;
      readyAt?: Date | null | undefined;
      localAuthPath?: string | null | undefined;
      whatsAppAccountId?: string | null | undefined;
    }>;
    whatsAppAccounts: Array<{
      id: string;
      identityId?: string | null | undefined;
      displayName: string | null;
      wid?: string | null | undefined;
      phoneNumber?: string | null | undefined;
      createdAt?: Date | undefined;
      updatedAt?: Date | undefined;
      phoneNumberVerifiedAt?: Date | null | undefined;
      lastReadyAt?: Date | null | undefined;
    }>;
    runtimeBindings: Array<{
      id: string;
      whatsAppSessionId: string;
      whatsAppAccountId: string;
      displayName?: string | null | undefined;
      envFile?: string | null | undefined;
      appPort?: number | null | undefined;
      appBaseUrl?: string | null | undefined;
      autoRecoverEnabled?: boolean | undefined;
      desiredRunning?: boolean | undefined;
    }>;
    deletedRuntimeBindingIds: string[];
    scopes: Array<{ id: string; whatsAppAccountId: string | null; kind?: 'GROUP_BUNDLE' | 'GLOBAL'; parentProfileId?: string | null | undefined }>;
    groups: Array<{
      id: string;
      runtimeBindingId: string;
      chatId: string;
      displayName: string;
      enrollmentStatus: string;
      managementMode: string;
      unitIds: string[];
      communityMetadata?: {
        linkedParentChatId?: string | null | undefined;
        isCommunity?: boolean | null | undefined;
        isCommunityAnnounce?: boolean | null | undefined;
      } | null | undefined;
      coverageGrant?: {
        enabled: boolean;
      } | null | undefined;
    }>;
    pluginInstallations: Array<{
      id: string;
      pluginId: string;
      version: string;
      packageManifestJson: Record<string, unknown>;
      status: string;
      sourceKind: string;
      trustLevel: string;
      installedPath?: string | undefined;
      compatibilityJson: Record<string, unknown>;
      dependencyJson: Array<Record<string, unknown>>;
      removalStateJson: Record<string, unknown> | null;
      installedAt: Date;
    }>;
    pluginInstances: Array<{
      id: string;
      pluginId: string;
      botProfileId: string;
      enabled: boolean;
      configJson: Record<string, unknown>;
      updatedAt: Date;
    }>;
    mfaEvidenceAccountIds: string[];
  } = {
    runtimeBindingConfig: seed.runtimeBindingConfig ?? null,
    runtimeSetting: seed.runtimeSetting ?? null,
    runtimeSettingsByKey: new Map(),
    globalRuntimeSetting: seed.globalRuntimeSetting ?? null,
    whatsAppSessions: [],
    whatsAppAccounts: seed.whatsAppAccounts ?? [],
    runtimeBindings: [],
    deletedRuntimeBindingIds: [],
    scopes: seed.scopes ?? [],
    groups: (seed.groups ?? []).map((group, index) => ({
      id: group.id ?? `group-${index + 1}`,
      runtimeBindingId: group.runtimeBindingId ?? 'docker-local',
      chatId: group.chatId,
      displayName: group.displayName,
      enrollmentStatus: group.enrollmentStatus ?? 'ENROLLED',
      managementMode: group.managementMode ?? 'MANAGE',
      unitIds: group.unitIds ?? [],
      ...(group.communityMetadata !== undefined ? { communityMetadata: group.communityMetadata } : {}),
      ...(group.coverageGrant !== undefined ? { coverageGrant: group.coverageGrant } : {})
    })),
    pluginInstallations: (seed.pluginInstallations ?? []).map((installation) => ({
      id: `installation-${installation.pluginId}`,
      ...(installation.pluginId === 'official.nl-assistant' ? {} : installation.pluginId === plannerPackage.pluginId ? plannerInstallation : officialPluginInstallation(installation.pluginId)),
      ...installation,
      packageManifestJson: catalogContract(installation.packageManifestJson),
      version: String(installation.packageManifestJson.version ?? '0.1.0'),
      status: installation.status ?? 'INSTALLED',
      sourceKind: installation.pluginId === 'official.nl-assistant' ? 'BUNDLED' : 'ARCHIVE',
      trustLevel: 'OFFICIAL',
      compatibilityJson: { coreApiRange: String(installation.packageManifestJson.coreApiRange ?? '*'), compatible: true },
      dependencyJson: Array.isArray(installation.packageManifestJson.dependencies)
        ? installation.packageManifestJson.dependencies as Array<Record<string, unknown>>
        : [],
      removalStateJson: installation.removalStateJson ?? null,
      installedAt: installation.installedAt ?? new Date('2026-06-16T10:00:00Z')
    })),
    pluginInstances: (seed.pluginInstances ?? []).map((instance, index) => ({ id: `plugin-instance-${index + 1}`, ...instance })),
    mfaEvidenceAccountIds: seed.mfaEvidenceAccountIds ?? []
  };
  const db = {
    state,
    permission: { upsert: vi.fn(async ({ create }: { create: { action: string; description: string } }) => create) },
    unit: { findFirst: vi.fn(async () => null) },
    unitAuthority: { findUnique: async ({ where }: { where: { unitId: string } }) =>
      ({ soloBotId: 'bot', defaultProfileId: where.unitId.slice(5), specialists: [] }) },
    bot: { findUnique: async () => null, findMany: async () => [{ id: 'bot', account: { runtimeBinding: { id: 'docker-local' } } }] },
    unitProfile: { findUnique: async ({ where }: { where: { profileId: string } }) => ({ unitId: 'unit-' + where.profileId }) },
    unitChat: {
      findMany: async ({ where }: { where: { unitId: string } }) =>
        state.groups.filter(group => group.unitIds.some(profile => 'unit-' + profile === where.unitId)),
      findUnique: async ({ where }: { where: { chatId: string } }) => {
        const profile = state.groups.find(group => group.chatId === where.chatId)?.unitIds[0];
        return profile ? { unitId: 'unit-' + profile } : null;
      }
    },
    pluginDefinition: { findMany: vi.fn(async () => []) },
    pluginIdentityConfig: { findMany: vi.fn(async () => []) },
    pluginDataRecord: { findMany: vi.fn(async () => []) },
    pluginDataMigration: { findMany: vi.fn(async () => []) },
    pluginQuotaUsage: { findMany: vi.fn(async () => []) },
    pluginRegistrySource: { findMany: vi.fn(async () => []) },
    whatsAppSession: {
      upsert: async (input: {
        where: { id: string };
        create: { id: string; displayName?: string | null; localAuthPath?: string | null };
        update: { displayName?: string | null; localAuthPath?: string | null };
      }) => {
        const existing = state.whatsAppSessions.find((session) => session.id === input.where.id);
        if (existing) {
          if (Object.hasOwn(input.update, 'displayName')) {
            existing.displayName = input.update.displayName ?? null;
          }
          if (Object.hasOwn(input.update, 'localAuthPath')) {
            existing.localAuthPath = input.update.localAuthPath ?? null;
          }
          return existing;
        }
        const created = {
          id: input.create.id,
          displayName: input.create.displayName ?? null,
          localAuthPath: input.create.localAuthPath ?? null
        };
        state.whatsAppSessions.push(created);
        return created;
      },
      update: async (input: {
        where: { id: string };
        data: { displayName?: string | null; localAuthPath?: string | null };
      }) => {
        const existing = state.whatsAppSessions.find((session) => session.id === input.where.id);
        if (!existing) {
          throw new Error(`Missing WhatsApp session ${input.where.id}`);
        }
        if (Object.hasOwn(input.data, 'displayName')) {
          existing.displayName = input.data.displayName ?? null;
        }
        if (Object.hasOwn(input.data, 'localAuthPath')) {
          existing.localAuthPath = input.data.localAuthPath ?? null;
        }
        return existing;
      },
      findUnique: async (input: { where: { id: string } }) => {
        const session = state.whatsAppSessions.find((row) => row.id === input.where.id);
        if (!session) {
          return null;
        }
        const account = session.whatsAppAccountId
          ? state.whatsAppAccounts.find((row) => row.id === session.whatsAppAccountId) ?? null
          : null;
        return {
          id: session.id,
          displayName: session.displayName,
          wid: session.wid ?? null,
          state: session.state ?? null,
          readyAt: session.readyAt ?? null,
          localAuthPath: session.localAuthPath ?? null,
          account
        };
      },
      deleteMany: async (input: { where: { id?: string | { in?: string[] } } }) => {
        const ids = Array.isArray((input.where.id as { in?: string[] } | undefined)?.in)
          ? new Set((input.where.id as { in: string[] }).in)
          : typeof input.where.id === 'string'
            ? new Set([input.where.id])
            : null;
        const before = state.whatsAppSessions.length;
        state.whatsAppSessions = ids
          ? state.whatsAppSessions.filter((session) => !ids.has(session.id))
          : [];
        return { count: before - state.whatsAppSessions.length };
      },
      findMany: async () => state.whatsAppSessions.map((session) => ({
        account: session.whatsAppAccountId
          ? state.whatsAppAccounts.find((row) => row.id === session.whatsAppAccountId) ?? null
          : null,
        id: session.id,
        displayName: session.displayName,
        wid: session.wid ?? null,
        state: session.state ?? null,
        readyAt: session.readyAt ?? null
      }))
    },
    whatsAppAccount: {
      upsert: async (input: {
        where: { id?: string; wid?: string };
        create: { id?: string; wid?: string | null; displayName?: string | null };
        update: { wid?: string | null; displayName?: string | null };
      }) => {
        const existing = state.whatsAppAccounts.find((account) =>
          (input.where.id !== undefined && account.id === input.where.id) ||
          (input.where.wid !== undefined && account.wid === input.where.wid)
        );
        if (existing) {
          if (Object.hasOwn(input.update, 'displayName')) {
            existing.displayName = input.update.displayName ?? null;
          }
          if (Object.hasOwn(input.update, 'wid')) {
            existing.wid = input.update.wid ?? null;
          }
          return existing;
        }
        const created = {
          id: input.create.id ?? generatedAccountId(input.create.wid ?? input.where.wid ?? 'account'),
          displayName: input.create.displayName ?? null,
          wid: input.create.wid ?? input.where.wid ?? null
        };
        state.whatsAppAccounts.push(created);
        return created;
      },
      create: async (input: { data: { id: string; displayName?: string | null; wid?: string | null } }) => {
        const created = { id: input.data.id, displayName: input.data.displayName ?? null, wid: input.data.wid ?? null };
        state.whatsAppAccounts.push(created);
        return created;
      },
      update: async (input: {
        where: { id: string };
        data: { displayName?: string | null; wid?: string | null };
      }) => {
        const existing = state.whatsAppAccounts.find((profile) => profile.id === input.where.id);
        if (!existing) {
          throw new Error(`Missing account ${input.where.id}`);
        }
        if (Object.hasOwn(input.data, 'displayName')) {
          existing.displayName = input.data.displayName ?? null;
        }
        if (Object.hasOwn(input.data, 'wid')) {
          existing.wid = input.data.wid ?? null;
        }
        return existing;
      },
      findFirst: vi.fn(async () => null),
      findUnique: async (input: { where: { id?: string; wid?: string }; include?: { sessions?: unknown; runtimeBinding?: unknown } }) => {
        const account = state.whatsAppAccounts.find((candidate) =>
          (input.where.id !== undefined && candidate.id === input.where.id) ||
          (input.where.wid !== undefined && candidate.wid === input.where.wid)
        ) ?? null;
        if (!account || !input.include) {
          return account;
        }
        return {
          ...account,
          ...(input.include.sessions
            ? { sessions: state.whatsAppSessions.filter((session) => session.whatsAppAccountId === account.id).map((session) => ({ id: session.id })) }
            : {}),
          ...(input.include.runtimeBinding
            ? { runtimeBinding: state.runtimeBindings.find((binding) => binding.whatsAppAccountId === account.id) ?? null }
            : {})
        };
      },
      findMany: async () => state.whatsAppAccounts.map((profile) => ({
        id: profile.id,
        displayName: profile.displayName,
        phoneNumber: profile.phoneNumber ?? null,
        wid: profile.wid ?? null,
        createdAt: profile.createdAt ?? new Date('2026-06-16T10:00:00Z'),
        updatedAt: profile.updatedAt ?? new Date('2026-06-16T10:00:00Z'),
        phoneNumberVerifiedAt: profile.phoneNumberVerifiedAt ?? null,
        lastReadyAt: profile.lastReadyAt ?? null,
        providerLinks: [],
        sessions: state.whatsAppSessions
          .filter((session) => session.whatsAppAccountId === profile.id)
          .map((session) => ({ id: session.id })),
        runtimeBinding: state.runtimeBindings.find((binding) => binding.whatsAppAccountId === profile.id) ?? null,
        _count: {
          runtimeBindings: state.runtimeBindings.filter((binding) => binding.whatsAppAccountId === profile.id).length
        }
      })),
      delete: async (input: { where: { id: string } }) => {
        const index = state.whatsAppAccounts.findIndex((profile) => profile.id === input.where.id);
        if (index < 0) {
          throw new Error(`Missing account ${input.where.id}`);
        }
        const [deleted] = state.whatsAppAccounts.splice(index, 1);
        return deleted;
      }
    },
    runtimeBinding: {
      upsert: async (input: {
        where: { id: string };
        create: {
          id: string;
          whatsAppSessionId: string;
          whatsAppAccountId: string;
          displayName?: string | null;
          envFile?: string | null;
          appPort?: number | null;
          appBaseUrl?: string | null;
        };
        update: {
          whatsAppSessionId?: string;
          whatsAppAccountId?: string;
          displayName?: string | null;
          envFile?: string | null;
          appPort?: number | null;
          appBaseUrl?: string | null;
        };
      }) => {
        const existing = state.runtimeBindings.find((binding) => binding.id === input.where.id);
        if (existing) {
          Object.assign(existing, input.update);
          return existing;
        }
        const created = {
          id: input.create.id,
          whatsAppSessionId: input.create.whatsAppSessionId,
          whatsAppAccountId: input.create.whatsAppAccountId,
          displayName: input.create.displayName ?? null,
          envFile: input.create.envFile ?? null,
          appPort: input.create.appPort ?? null,
          appBaseUrl: input.create.appBaseUrl ?? null
        };
        state.runtimeBindings.push(created);
        return created;
      },
      update: async (input: {
        where: { id: string };
        data: { displayName?: string | null };
      }) => {
        const existing = state.runtimeBindings.find((binding) => binding.id === input.where.id);
        if (!existing) {
          throw new Error(`Missing account binding ${input.where.id}`);
        }
        Object.assign(existing, input.data);
        return existing;
      },
      deleteMany: async (input: { where: { id?: string; whatsAppAccountId?: string; whatsAppSessionId?: string } }) => {
        const deleted = state.runtimeBindings.filter((binding) =>
          (input.where.id === undefined || binding.id === input.where.id) &&
          (input.where.whatsAppAccountId === undefined || binding.whatsAppAccountId === input.where.whatsAppAccountId) &&
          (input.where.whatsAppSessionId === undefined || binding.whatsAppSessionId === input.where.whatsAppSessionId)
        );
        if (deleted.length) {
          state.deletedRuntimeBindingIds.push(...deleted.map((binding) => binding.id));
        } else if (input.where.id) {
          state.deletedRuntimeBindingIds.push(input.where.id);
        }
        state.runtimeBindings = state.runtimeBindings.filter((binding) => !deleted.includes(binding));
        return { count: deleted.length };
      },
      findUnique: async (input: { where: { id?: string; whatsAppAccountId?: string } }) => {
        const binding = state.runtimeBindings.find((row) =>
          (input.where.id !== undefined && row.id === input.where.id) ||
          (input.where.whatsAppAccountId !== undefined && row.whatsAppAccountId === input.where.whatsAppAccountId)
        );
        const account = binding
          ? state.whatsAppAccounts.find((row) => row.id === binding.whatsAppAccountId) ?? null
          : null;
        return binding ? {
          id: binding.id,
          whatsAppSessionId: binding.whatsAppSessionId,
          whatsAppAccountId: binding.whatsAppAccountId,
          displayName: binding.displayName ?? null,
          envFile: binding.envFile ?? null,
          appPort: binding.appPort ?? null,
          appBaseUrl: binding.appBaseUrl ?? null,
          autoRecoverEnabled: binding.autoRecoverEnabled ?? false,
          desiredRunning: binding.desiredRunning ?? false,
          account: account ?? { displayName: null, wid: null, phoneNumber: null }
        } : null;
      },
      findFirst: async (input: { where?: { whatsAppSessionId?: string | undefined } | undefined }) => {
        const rows = input.where?.whatsAppSessionId
          ? state.runtimeBindings.filter((binding) => binding.whatsAppSessionId === input.where?.whatsAppSessionId)
          : state.runtimeBindings;
        return rows[0] ?? null;
      },
      findMany: async (input?: { where?: { appPort?: { not: null } } }) => state.runtimeBindings
        .filter((binding) => input?.where?.appPort ? binding.appPort !== null && binding.appPort !== undefined : binding.envFile)
        .map((binding) => {
          const session = state.whatsAppSessions.find((row) => row.id === binding.whatsAppSessionId);
          return {
            id: binding.id,
            whatsAppSessionId: binding.whatsAppSessionId,
            whatsAppAccountId: binding.whatsAppAccountId,
            envFile: binding.envFile ?? null,
            appPort: binding.appPort ?? null,
            appBaseUrl: binding.appBaseUrl ?? null,
            whatsAppSession: {
              id: binding.whatsAppSessionId,
              authStrategy: 'local',
              localAuthPath: session?.localAuthPath ?? `/app/data/wwebjs_auth/sessions/${binding.whatsAppSessionId}`
            }
          };
        })
    },
    runtimeBindingConfig: {
      findUnique: async () => state.runtimeBindingConfig,
      upsert: async (input: { create: { configJson: Record<string, unknown> }; update: { configJson: Record<string, unknown> } }) => {
        state.runtimeBindingConfig = {
          configJson: input.update.configJson ?? input.create.configJson,
          updatedAt: new Date('2026-06-16T12:00:00Z'),
          importedFromEnvAt: null
        };
        return state.runtimeBindingConfig;
      }
    },
    runtimeSetting: {
      findUnique: async (input?: { where?: { whatsAppAccountId_key?: { key?: string } } }) => {
        const key = input?.where?.whatsAppAccountId_key?.key;
        if (key && state.runtimeSettingsByKey.has(key)) return state.runtimeSettingsByKey.get(key);
        return state.runtimeSettingsByKey.size ? null : state.runtimeSetting;
      },
      findFirst: async ({ where }: { where: { key: string } }) =>
        state.runtimeSettingsByKey.get(where.key) ?? state.globalRuntimeSetting,
      create: async ({ data }: { data: { key: string; whatsAppAccountId: string | null; valueJson: Record<string, unknown> } }) => {
        const record = { ...data, id: data.key, updatedAt: new Date(), importedFromEnvAt: null };
        state.runtimeSettingsByKey.set(data.key, record);
        state.runtimeSetting = record;
        return record;
      },
      update: async ({ where, data }: { where: { id: string }; data: { valueJson: Record<string, unknown> } }) => {
        const record = { ...state.runtimeSettingsByKey.get(where.id)!, ...data, updatedAt: new Date() };
        state.runtimeSettingsByKey.set(where.id, record);
        state.runtimeSetting = record;
        return record;
      },
      upsert: async (input: { where?: { whatsAppAccountId_key?: { key?: string } }; create: { valueJson: Record<string, unknown> }; update: { valueJson: Record<string, unknown> } }) => {
        const record = {
          valueJson: input.update.valueJson ?? input.create.valueJson,
          updatedAt: new Date('2026-06-16T12:00:00Z'),
          importedFromEnvAt: null
        };
        const key = input.where?.whatsAppAccountId_key?.key;
        if (key) state.runtimeSettingsByKey.set(key, record);
        state.runtimeSetting = record;
        return record;
      }
    },
    crewRoster: { findUnique: async () => null },
    botSetting: {
      findUnique: async (input?: { where: { key: string } }) => {
        const key = input?.where.key;
        if (key?.startsWith('whatsappWeb.compatibility.')) {
          return compatibilitySettings.has(key) ? { valueJson: compatibilitySettings.get(key), updatedAt: new Date() } : null;
        }
        return state.botSetting ?? null;
      },
      create: async ({ data }: { data: { key: string; valueJson: unknown } }) => {
        if (compatibilitySettings.has(data.key)) throw new Error('Duplicate key');
        compatibilitySettings.set(data.key, data.valueJson);
      },
      deleteMany: async (input?: { where: { key?: string; valueJson?: { equals: unknown } } }) => {
        if (input?.where.key === TEMPORARY_RUNTIME_KEY) {
          const match = isDeepStrictEqual(compatibilitySettings.get(TEMPORARY_RUNTIME_KEY), input.where.valueJson?.equals);
          if (match) compatibilitySettings.delete(TEMPORARY_RUNTIME_KEY);
          return { count: Number(match) };
        }
        state.botSetting = undefined;
        return { count: 1 };
      },
      upsert: async (input: { create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
        state.botSetting = { valueJson: input.update.valueJson ?? input.create.valueJson, updatedAt: new Date() };
        return state.botSetting;
      }
    },
    botProfile: {
      findFirst: async ({ where }: { where: { id: string; whatsAppAccountId?: string;
        OR?: Array<{ ownership?: unknown; OR?: Array<{ whatsAppAccountId?: string; kind?: { not: string } }> }> }; select?: unknown }) =>
        state.scopes.find(scope => scope.id === where.id
          && (!where.whatsAppAccountId || scope.whatsAppAccountId === where.whatsAppAccountId)
          && (!where.OR || where.OR.some(branch => !!branch.ownership && scope.kind !== 'GLOBAL'))) ?? null,
      findUnique: async (input: { where: { id: string }; select?: unknown }) =>
        state.scopes.find((scope) => scope.id === input.where.id) ?? null
    },
    unitCoverage: {
      findFirst: async ({ where }: { where: { group: { chatId: string } } }) => {
        const profile = state.groups.find(g => g.chatId === where.group.chatId)?.unitIds[0];
        return profile ? { botProfileId: profile, unitId: 'unit-' + profile } : null;
      },
      findMany: async (input: {
        where: {
          botProfileId?: string;
          groupId?: string;
          directlyAttached?: boolean;
          inheritedFromCommunityGroupId?: { not?: null };
          group?: { runtimeBindingId?: string };
        };
        take?: number;
        orderBy?: unknown;
        include?: unknown;
      }) => {
        const rows = state.groups
          .filter((group) => !input.where.group?.runtimeBindingId || group.runtimeBindingId === input.where.group.runtimeBindingId)
          .flatMap((group) => group.unitIds.map((unitId) => ({
            id: `${unitId}:${group.id}`,
            botProfileId: unitId,
            groupId: group.id,
            directlyAttached: true,
            inheritedFromCommunityGroupId: null,
            group: groupRecord(group, { includeScopes: false })
          })))
          .filter((row) => !input.where.botProfileId || row.botProfileId === input.where.botProfileId)
          .filter((row) => !input.where.groupId || row.groupId === input.where.groupId)
          .filter((row) => input.where.directlyAttached === undefined || row.directlyAttached === input.where.directlyAttached)
          .filter((row) => !input.where.inheritedFromCommunityGroupId?.not || row.inheritedFromCommunityGroupId !== null);
        return input.take ? rows.slice(0, input.take) : rows;
      }
    },
    groupRegistry: {
      findFirst: async (input: { where?: Record<string, unknown>; orderBy?: unknown; select?: Record<string, boolean> }) => {
        const group = state.groups.find((candidate) => matchesGroupWhere(candidate, input.where ?? {}));
        return group ? groupRecord(group, { select: input.select, includeScopes: true }) : null;
      },
      findMany: async (input?: { where?: Record<string, unknown>; orderBy?: unknown; select?: Record<string, boolean> }) =>
        state.groups
          .filter((candidate) => matchesGroupWhere(candidate, input?.where ?? {}))
          .map((group) => groupRecord(group, { select: input?.select, includeScopes: true })),
      findUnique: async (input: {
        where: { runtimeBindingId_chatId?: { runtimeBindingId: string; chatId: string } };
        include?: Record<string, unknown>;
        select?: Record<string, boolean>;
      }) => {
        const key = input.where.runtimeBindingId_chatId;
        const group = state.groups.find((candidate) =>
          candidate.runtimeBindingId === key?.runtimeBindingId && candidate.chatId === key.chatId
        );
        return group ? groupRecord(group, {
          select: input.select,
          includeScopes: Boolean(input.include?.coverage || input.select?.coverage),
          includeCoverageGrants: Boolean(input.include?.topologyCoverageGrants)
        }) : null;
      }
    },
    pluginInstance: {
      findMany: async ({ where }: { where?: { pluginId?: string } } = {}) =>
        state.pluginInstances.filter(instance => !where?.pluginId || instance.pluginId === where.pluginId),
      findUnique: async (input: { where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } }; select?: unknown }) => {
        const key = input.where.pluginId_botProfileId;
        return state.pluginInstances.find((instance) => instance.pluginId === key.pluginId && instance.botProfileId === key.botProfileId) ?? null;
      },
      upsert: async (input: {
        where: { pluginId_botProfileId: { pluginId: string; botProfileId: string } };
        create: { pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> };
        update: { enabled?: boolean; configJson: Record<string, unknown> };
      }) => {
        const key = input.where.pluginId_botProfileId;
        const existing = state.pluginInstances.find((instance) => instance.pluginId === key.pluginId && instance.botProfileId === key.botProfileId);
        if (existing) {
          existing.enabled = input.update.enabled ?? existing.enabled;
          existing.configJson = input.update.configJson;
          existing.updatedAt = new Date('2026-06-16T12:00:00Z');
          return existing;
        }
        const created = {
          id: `plugin-instance-${state.pluginInstances.length + 1}`,
          pluginId: input.create.pluginId,
          botProfileId: input.create.botProfileId,
          enabled: input.create.enabled,
          configJson: input.create.configJson,
          updatedAt: new Date('2026-06-16T12:00:00Z')
        };
        state.pluginInstances.push(created);
        return created;
      },
      // Control catalog saves use optimistic concurrency (updateMany on id + updatedAt) and create
      // for new scopes, as in ControlCatalogService.patchPluginScopeConfig since 2026-10-15.
      updateMany: async (input: {
        where: { id?: string; updatedAt?: Date; pluginId?: string; botProfileId?: string };
        data: { enabled?: boolean; configJson?: Record<string, unknown> };
      }) => {
        const matches = state.pluginInstances.filter((instance) =>
          (input.where.id === undefined || instance.id === input.where.id) &&
          (input.where.pluginId === undefined || instance.pluginId === input.where.pluginId) &&
          (input.where.botProfileId === undefined || instance.botProfileId === input.where.botProfileId) &&
          (input.where.updatedAt === undefined || instance.updatedAt.getTime() === input.where.updatedAt.getTime()));
        for (const instance of matches) {
          if (input.data.enabled !== undefined) instance.enabled = input.data.enabled;
          if (input.data.configJson !== undefined) instance.configJson = input.data.configJson;
          instance.updatedAt = new Date(instance.updatedAt.getTime() + 1_000);
        }
        return { count: matches.length };
      },
      create: async (input: {
        data: { pluginId: string; botProfileId: string; enabled: boolean; configJson: Record<string, unknown> };
      }) => {
        if (state.pluginInstances.some((instance) =>
          instance.pluginId === input.data.pluginId && instance.botProfileId === input.data.botProfileId)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        const created = { id: `plugin-instance-${state.pluginInstances.length + 1}`, ...input.data,
          updatedAt: new Date('2026-06-16T12:00:00Z') };
        state.pluginInstances.push(created);
        return created;
      }
    },
    // Both language-pack projections are empty in this fixture.
    $queryRaw: async () => [],
    languagePackInstallation: {
      findMany: async () => []
    },
    localePreference: {
      findUnique: async (input: { where: { whatsAppAccountId_subjectKind_subjectId: { subjectKind: string; subjectId: string } } }) => {
        const key = input.where.whatsAppAccountId_subjectKind_subjectId;
        const locale = key.subjectKind === 'PROFILE' ? seed.scopeLocales?.[key.subjectId] : undefined;
        return locale ? { locale, subjectId: key.subjectId } : null;
      }
    },
    pluginInstallation: {
      findFirst: async (input: { where?: { pluginId?: string | undefined; status?: string | undefined }; orderBy?: unknown }) =>
        state.pluginInstallations.find((installation) =>
          (!input.where?.pluginId || installation.pluginId === input.where.pluginId) &&
          (!input.where?.status || installation.status === input.where.status)
        ) ?? null,
      findMany: async (input?: { where?: { pluginId?: string; status?: string | { in: string[] } | undefined }; orderBy?: unknown }) =>
        state.pluginInstallations.filter((installation) =>
          (!input?.where?.pluginId || installation.pluginId === input.where.pluginId) &&
          (!input?.where?.status || (typeof input.where.status === 'string'
            ? installation.status === input.where.status
            : input.where.status.in.includes(installation.status)))
        )
    },
    topomareMfaWhatsappReceipt: {
      findFirst: async (input: { where: { whatsAppAccountId: string } }) => (
        state.mfaEvidenceAccountIds.includes(input.where.whatsAppAccountId)
          ? { id: `mfa-receipt-${input.where.whatsAppAccountId}` }
          : null
      )
    },
    topomareMfaWhatsappRateWindow: {
      findFirst: async () => null
    }
  };
  return Object.assign(db, {
    compatibilitySettings,
    $executeRaw: vi.fn(async () => 1),
    $transaction: async <T>(callback: (tx: typeof db) => Promise<T>): Promise<T> => callback(db)
  });
}

function generatedAccountId(wid: string): string {
  const safe = wid.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  return `wa-${safe || 'account'}`;
}

function matchesGroupWhere(group: ReturnType<typeof fakeDb>['state']['groups'][number], where: Record<string, unknown>): boolean {
  if (typeof where.runtimeBindingId === 'string' && group.runtimeBindingId !== where.runtimeBindingId) {
    return false;
  }
  if (typeof where.enrollmentStatus === 'string' && group.enrollmentStatus !== where.enrollmentStatus) {
    return false;
  }
  // The seed's coverageGrant stands for the root's inheritance grant (TopologyCoverageGrant).
  const grants = where.topologyCoverageGrants as { some?: { enabled?: boolean } } | undefined;
  if (grants?.some) {
    if (!group.coverageGrant) return false;
    if (grants.some.enabled !== undefined && group.coverageGrant.enabled !== grants.some.enabled) return false;
  }
  const communityMetadata = where.communityMetadata as {
    is?: { linkedParentChatId?: string; isCommunity?: boolean; isCommunityAnnounce?: boolean };
  } | undefined;
  if (communityMetadata?.is) {
    if (!group.communityMetadata) return false;
    if (communityMetadata.is.linkedParentChatId !== undefined && group.communityMetadata.linkedParentChatId !== communityMetadata.is.linkedParentChatId) return false;
    if (communityMetadata.is.isCommunity !== undefined && group.communityMetadata.isCommunity !== communityMetadata.is.isCommunity) return false;
    if (communityMetadata.is.isCommunityAnnounce !== undefined && group.communityMetadata.isCommunityAnnounce !== communityMetadata.is.isCommunityAnnounce) return false;
  }
  const scopes = where.coverage as {
    some?: { botProfileId?: string | { in: string[] }; directlyAttached?: boolean };
  } | undefined;
  if (scopes?.some?.botProfileId) {
    const matchesScope = typeof scopes.some.botProfileId === 'string'
      ? group.unitIds.includes(scopes.some.botProfileId)
      : scopes.some.botProfileId.in.some((unitId) => group.unitIds.includes(unitId));
    if (!matchesScope) return false;
  }
  return true;
}

function groupRecord(
  group: ReturnType<typeof fakeDb>['state']['groups'][number],
  options: {
    select?: Record<string, boolean> | undefined;
    includeScopes?: boolean | undefined;
    includeCoverageGrants?: boolean | undefined;
  }
) {
  const record: Record<string, unknown> = {
    id: group.id,
    runtimeBindingId: group.runtimeBindingId,
    chatId: group.chatId,
    displayName: group.displayName,
    enrollmentStatus: group.enrollmentStatus,
    managementMode: group.managementMode,
    communityMetadata: group.communityMetadata ?? null,
    topologyCoverageGrants: group.coverageGrant ? [{ id: `grant:${group.id}`, ...group.coverageGrant }] : [],
    coverage: group.unitIds.map((unitId) => ({
      id: `${unitId}:${group.id}`,
      botProfileId: unitId,
      directlyAttached: true,
      inheritedFromCommunityGroupId: null
    }))
  };
  if (!options.includeScopes) {
    record.coverage = [];
  }
  if (!options.includeCoverageGrants) {
    record.topologyCoverageGrants = [];
  }
  if (!options.select) {
    return record;
  }
  return Object.fromEntries(Object.entries(options.select)
    .filter(([, enabled]) => enabled)
    .map(([key]) => [key, (record as Record<string, unknown>)[key]]));
}

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-control-catalog-'));
  tempDirs.push(dir);
  return dir;
}
