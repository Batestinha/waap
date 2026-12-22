import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StandaloneLifecycleBroker, botComposeOverlay, botProjectName, startStandaloneLifecycleBroker } from '../src/platform/operatorConsole/standaloneLifecycleBroker';
import { UnixLifecycleBrokerClient, STANDALONE_LIFECYCLE_SOCKET } from '../src/platform/operatorConsole/lifecycleBrokerClient';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), 'wabp-broker-'));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
  const run = vi.fn(async (_args: string[], _env: NodeJS.ProcessEnv) => ({ exitCode: 0, output: 'ok' }));
  const broker = new StandaloneLifecycleBroker({
    socketPath: '/unused', runtimeRoot: root, repoRoot: '/app', run, log: () => undefined,
    env: {
      WABP_APPLICATION_IMAGE: 'whatsapp-bot-platform:local',
      WABP_SHARED_VOLUME_PREFIX: 'whatsapp-bot-platform',
      DATABASE_URL: 'postgresql://wa_bot:wa_bot@wabp-whatsapp-bot-platform-postgres:5432/wa_bot',
      SECRET_ENCRYPTION_KEY_FILE: '/app/data/instance/secret-encryption.key',
      UNRELATED_BROKER_SECRET: 'never forwarded'
    }
  });
  return { broker, run };
}

function request(action: string, runtimeBindingId = 'bot-a') {
  return JSON.stringify({ schemaVersion: 'topomare.wabp.lifecycle.v1', action, runtimeBindingId, requestId: randomUUID(), expectedReleaseDigest: '' });
}

describe('standalone lifecycle broker', () => {
  it('starts the bound bot with fixed Compose arguments and strips redirecting variables', async () => {
    const { broker, run } = setup({
      '.env.bot-a': [
        'RUNTIME_BINDING_ID=bot-a', 'WHATSAPP_SESSION_ID=bot-a', 'PLUGIN_RUNTIME_WORKERS=1', 'WABP_BOT_NETWORK_ALIAS=wabp-bot-a',
        'WAAP_APPLICATION_IMAGE=untrusted', 'WAAP_SHARED_VOLUME_PREFIX=untrusted', 'WABP_APPLICATION_IMAGE=evil/image:latest', 'COMPOSE_FILE=/etc/evil.yml', 'DOCKER_HOST=tcp://x',
        'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE=/etc/shadow', 'WABP_SHARED_VOLUME_PREFIX=other', 'NODE_OPTIONS=--require /x'
      ].join('\n'),
      '.env.bot-b': 'RUNTIME_BINDING_ID=bot-b\n'
    });
    const result = await broker.handle(request('start'));
    expect(result).toMatchObject({ status: 'succeeded', exitCode: 0, action: 'start', runtimeBindingId: 'bot-a' });
    const [args, env] = run.mock.calls[0]!;
    expect(args).toEqual(['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml', '-p', 'wa-bot-bot-a',
      '--profile', 'account-runtime', 'up', '-d', '--no-build', '--force-recreate', 'bot']);
    expect(env).toMatchObject({
      RUNTIME_BINDING_ID: 'bot-a', PLUGIN_RUNTIME_WORKERS: '1', WABP_BOT_NETWORK_ALIAS: 'wabp-bot-a',
      WABP_APPLICATION_IMAGE: 'whatsapp-bot-platform:local', WABP_SHARED_VOLUME_PREFIX: 'whatsapp-bot-platform',
      SECRET_ENCRYPTION_KEY_FILE: '/app/data/instance/secret-encryption.key'
    });
    for (const key of ['COMPOSE_FILE', 'DOCKER_HOST', 'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_HOST_FILE', 'NODE_OPTIONS', 'UNRELATED_BROKER_SECRET']) {
      expect(env).not.toHaveProperty(key);
    }
  });

  it('stops with a fixed command and refuses status, unknown bindings and malformed requests', async () => {
    const { broker, run } = setup({ '.env.bot-a': 'RUNTIME_BINDING_ID=bot-a\n', '.env.dup1': 'RUNTIME_BINDING_ID=bot-c\n', '.env.dup2': 'RUNTIME_BINDING_ID=bot-c\n' });
    expect(await broker.handle(request('stop'))).toMatchObject({ status: 'succeeded' });
    expect(run.mock.calls[0]![0].slice(-2)).toEqual(['stop', 'bot']);
    expect(await broker.handle(request('status'))).toMatchObject({ status: 'failed', exitCode: 1 });
    expect(await broker.handle(request('start', 'bot-z'))).toMatchObject({ status: 'failed', output: 'No runtime env file for binding bot-z.' });
    expect(await broker.handle(request('start', 'bot-c'))).toMatchObject({ status: 'failed' });
    expect(await broker.handle('{"action":"start"}')).toEqual({ error: 'invalid request' });
    expect(await broker.handle(request('start', '../etc'))).toEqual({ error: 'invalid request' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('reports a failed Compose run with a non-zero exit code', async () => {
    const { broker, run } = setup({ '.env.bot-a': 'RUNTIME_BINDING_ID=bot-a\n' });
    run.mockResolvedValueOnce({ exitCode: 0, output: '' });
    run.mockResolvedValueOnce({ exitCode: 17, output: 'image not found' });
    await broker.handle(request('start'));
    expect(await broker.handle(request('restart'))).toMatchObject({ status: 'failed', exitCode: 17, output: 'image not found' });
  });

  it('adds only an installation-configured bot overlay that exists', async () => {
    const { broker, run } = setup({ '.env.bot-a': 'RUNTIME_BINDING_ID=bot-a\nWABP_BOT_COMPOSE_OVERLAY=/etc/evil.yml\n' });
    await broker.handle(request('start'));
    expect(run.mock.calls[0]![0]).not.toContain('/etc/evil.yml');
    const dir = mkdtempSync(path.join(tmpdir(), 'wabp-overlay-'));
    dirs.push(dir);
    const overlay = path.join(dir, 'bot-overlay.yml');
    writeFileSync(overlay, 'services: {}\n');
    expect(botComposeOverlay({ WABP_BOT_COMPOSE_OVERLAY: overlay })).toBe(overlay);
    expect(botComposeOverlay({})).toBeNull();
    expect(() => botComposeOverlay({ WABP_BOT_COMPOSE_OVERLAY: 'relative.yml' })).toThrow();
    expect(() => botComposeOverlay({ WABP_BOT_COMPOSE_OVERLAY: path.join(dir, 'missing.yml') })).toThrow();
  });

  it('prefixes bot projects with the installation prefix only', () => {
    expect(botProjectName({}, 'bot-a')).toBe('wa-bot-bot-a');
    expect(botProjectName({ WABP_BOT_PROJECT_PREFIX: 'wabp-fresh-b6-bot' }, 'bot-a')).toBe('wabp-fresh-b6-bot-bot-a');
    expect(() => botProjectName({ WABP_BOT_PROJECT_PREFIX: 'Bad Prefix' }, 'bot-a')).toThrow();
  });

  it('answers the console client over a real socket after the client half-closes', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'wabp-broker-sock-'));
    dirs.push(root);
    writeFileSync(path.join(root, '.env.bot-a'), 'RUNTIME_BINDING_ID=bot-a\n');
    const socketPath = path.join(root, 'lifecycle.sock');
    const server = startStandaloneLifecycleBroker({ socketPath, runtimeRoot: root, repoRoot: '/app', env: {}, log: () => undefined,
      run: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return { exitCode: 0, output: 'started' }; } });
    await new Promise((resolve) => server.once('listening', resolve));
    const client = new UnixLifecycleBrokerClient(STANDALONE_LIFECYCLE_SOCKET, '');
    Object.defineProperty(client, 'socketPath', { value: socketPath });
    try {
      await expect(client.request('start', 'bot-a')).resolves.toMatchObject({ status: 'succeeded', output: 'started' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('lets the console client use the standalone socket without a release digest', () => {
    expect(() => new UnixLifecycleBrokerClient(STANDALONE_LIFECYCLE_SOCKET, '')).not.toThrow();
    expect(() => new UnixLifecycleBrokerClient('/run/topomare/wabp/lifecycle.sock', '')).toThrow('release digest');
    expect(() => new UnixLifecycleBrokerClient('/var/run/docker.sock', '')).toThrow('must be');
  });
});
