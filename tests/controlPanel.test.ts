import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertAllowedBind, loadControlPanelConfig } from '../src/core/controlPanel/config';
import { ControlPanelAuth } from '../src/core/controlPanel/auth';
import { createDefaultControlPanelModules } from '../src/core/controlPanel/defaultModules';
import { ControlPanelModuleRegistry } from '../src/core/controlPanel/moduleRegistry';
import { createControlPanelServer } from '../src/core/controlPanel/server';
import { ControlPanelOperationsService } from '../src/core/controlPanel/operationsService';
import { ControlPanelInstanceService } from '../src/core/controlPanel/instanceService';

const tempDirs: string[] = [];

describe('control panel', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to loopback and refuses private-interface bind unless remote mode is enabled', () => {
    expect(() => assertAllowedBind({ host: '127.0.0.1', remoteEnabled: false })).not.toThrow();
    expect(() => assertAllowedBind({ host: '192.168.10.20', remoteEnabled: false })).toThrow(
      'PANEL_REMOTE_ENABLED=true'
    );
    expect(() => assertAllowedBind({ host: '192.168.10.20', remoteEnabled: true })).not.toThrow();
  });

  it('refuses broad remote binds unless explicitly allowed', () => {
    expect(() => assertAllowedBind({ host: '0.0.0.0', remoteEnabled: true })).toThrow('all interfaces');

    vi.stubEnv('PANEL_ALLOW_BROAD_BIND', 'true');
    expect(() => assertAllowedBind({ host: '0.0.0.0', remoteEnabled: true })).not.toThrow();
  });

  it('requires a configured admin token for private remote mode', () => {
    const repoRoot = makeTempDir();

    expect(() =>
      loadControlPanelConfig({
        repoRoot,
        env: {
          PANEL_HOST: '192.168.10.20',
          PANEL_REMOTE_ENABLED: 'true',
          PANEL_AUTH_REQUIRED: 'true'
        } as NodeJS.ProcessEnv
      })
    ).toThrow('PANEL_ADMIN_TOKEN is required');
  });

  it('builds a manifest from registered modules', () => {
    const repoRoot = makeTempDir();
    const config = loadControlPanelConfig({ repoRoot, env: { PANEL_HOST: '127.0.0.1' } as NodeJS.ProcessEnv });
    const registry = new ControlPanelModuleRegistry(createDefaultControlPanelModules());
    const manifest = registry.manifest(config);

    expect(manifest.remote.mode).toBe('local');
    expect(manifest.modules.map((module) => module.id)).toContain('instances');
    expect(manifest.modules.flatMap((module) => module.pages).map((page) => page.id)).toEqual([
      'overview',
      'database',
      'instances',
      'remote-access',
      'groups',
      'scopes',
      'plugins',
      'permissions',
      'audit',
      'outbox',
      'settings',
      'language',
      'commands',
      'chat'
    ]);
  });

  it('serves the panel manifest without an authenticated session', async () => {
    const repoRoot = makeTempDir();
    const config = loadControlPanelConfig({
      repoRoot,
      env: {
        PANEL_HOST: '127.0.0.1',
        PANEL_AUTH_REQUIRED: 'true'
      } as NodeJS.ProcessEnv
    });
    const registry = new ControlPanelModuleRegistry(createDefaultControlPanelModules());
    const server = createControlPanelServer({
      config,
      auth: new ControlPanelAuth(config),
      registry,
      instances: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const response = await server.inject({ method: 'GET', url: '/api/v1/panel/manifest' });
    await server.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      product: { name: 'WA Bot Control Panel' },
      modules: expect.arrayContaining([
        expect.objectContaining({ id: 'instances' })
      ])
    });
  });

  it('serves non-empty static panel assets', async () => {
    const repoRoot = process.cwd();
    const config = loadControlPanelConfig({
      repoRoot,
      env: {
        PANEL_HOST: '127.0.0.1',
        PANEL_AUTH_REQUIRED: 'false'
      } as NodeJS.ProcessEnv
    });
    const registry = new ControlPanelModuleRegistry(createDefaultControlPanelModules());
    const server = createControlPanelServer({
      config,
      auth: new ControlPanelAuth(config),
      registry,
      instances: { launcherState: vi.fn() } as never,
      operations: {} as never
    });

    const [html, js, cacheBustedJs] = await Promise.all([
      server.inject({ method: 'GET', url: '/' }),
      server.inject({ method: 'GET', url: '/app.js' }),
      server.inject({ method: 'GET', url: '/app.js?v=20260612-remote-access' })
    ]);
    await server.close();

    expect(html.statusCode).toBe(200);
    expect(html.body).toContain('<div id="app">');
    expect(html.body).toContain('/app.js?v=20260612-remote-access');
    expect(html.headers['cache-control']).toBe('no-store');
    expect(js.statusCode).toBe(200);
    expect(js.body).toContain('async function init()');
    expect(js.headers['cache-control']).toBe('no-store');
    expect(cacheBustedJs.statusCode).toBe(200);
    expect(cacheBustedJs.body).toContain('location.hash = page.id;');
  });

  it('saves remote access settings without echoing the admin token', async () => {
    const repoRoot = makeTempDir();
    writeFileSync(path.join(repoRoot, '.env'), 'PANEL_HOST=127.0.0.1\nPANEL_PORT=3100\n', 'utf8');
    vi.stubEnv('BOT_ENV_FILE', '.env');
    const config = loadControlPanelConfig({
      repoRoot,
      env: {
        PANEL_HOST: '127.0.0.1',
        PANEL_AUTH_REQUIRED: 'false'
      } as NodeJS.ProcessEnv
    });
    const registry = new ControlPanelModuleRegistry(createDefaultControlPanelModules());
    const server = createControlPanelServer({
      config,
      auth: new ControlPanelAuth(config),
      registry,
      instances: new ControlPanelInstanceService(config),
      operations: {} as never
    });

    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/remote-access',
      payload: {
        panelHost: '100.94.230.31',
        panelPort: 3100,
        panelPublicOrigin: 'http://100.94.230.31:3100',
        panelRemoteEnabled: true,
        panelAuthRequired: true,
        panelAdminToken: 'secret-token',
        clearPanelAdminToken: false,
        panelAllowedOrigins: 'http://100.94.230.31:3100',
        panelOpenBrowser: false,
        panelAllowBroadBind: false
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
        adminTokenConfigured: true
      },
      restartRequired: true
    });
    expect(response.body).not.toContain('secret-token');
    const envText = readFileSync(path.join(repoRoot, '.env'), 'utf8');
    expect(envText).toContain('PANEL_HOST=100.94.230.31');
    expect(envText).toContain('PANEL_REMOTE_ENABLED=true');
    expect(envText).toContain('PANEL_ADMIN_TOKEN=secret-token');
  });

  it('reports missing migration tables without calling table-specific models', async () => {
    const db = {
      $queryRaw: vi.fn(async () => [{ table_name: 'GroupRegistry' }])
    };
    const operations = new ControlPanelOperationsService(db as never, {} as never);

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

  it('wires manifest-driven navigation to page ids', () => {
    const app = readFileSync(path.resolve('public/control-panel/app.js'), 'utf8');

    expect(app).toContain('location.hash = page.id;');
    expect(app).not.toContain('location.hash = id;');
  });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-control-panel-'));
  tempDirs.push(dir);
  return dir;
}
