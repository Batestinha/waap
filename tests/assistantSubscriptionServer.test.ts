import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TOKEN = 'test-token-test-token-test-token-0123';
const PORT = 18787 + (process.pid % 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const clients = path.resolve('tests/fixtures/assistant-subscription-clients');

describe('assistant subscription sidecar', () => {
  let root: string;
  let server: ChildProcess;
  const log = () => path.join(root, 'log');
  const stored = (id: string, provider: string) => path.join(root, 'data/accounts', id, `${provider}.json`);
  const seed = (id: string, provider: string, value: unknown) => {
    mkdirSync(path.dirname(stored(id, provider)), { recursive: true });
    writeFileSync(stored(id, provider), JSON.stringify(value));
  };
  const call = async (route: string, init: RequestInit = {}, token = TOKEN) => {
    const response = await fetch(`${BASE}${route}`, { ...init, headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() as any };
  };
  const complete = (id: string, mode: string, provider = 'anthropic', extra: object = {}) => {
    writeFileSync(path.join(log(), 'mode'), mode);
    return call(`/v1/accounts/${id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ provider, model: 'm', effort: 'high', system: 'SYSTEM', prompt: 'group text', schema: { type: 'object' }, timeoutMs: 5000, ...extra })
    });
  };

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'subscription-test-'));
    mkdirSync(log());
    writeFileSync(path.join(root, 'token'), TOKEN);
    // A wrapper reads the mode per call, since the server's environment is fixed at start.
    for (const name of ['claude', 'codex', 'script']) {
      mkdirSync(path.join(root, 'bin'), { recursive: true });
      writeFileSync(path.join(root, 'bin', name),
        `#!/bin/sh\nexport FAKE_LOG="${log()}"\nexport FAKE_MODE="$(cat "${log()}/mode" 2>/dev/null)"\nexec "${clients}/${name}" "$@"\n`, { mode: 0o755 });
    }
    server = spawn(process.execPath, ['ops/assistant-subscription/server.mjs'], {
      stdio: 'inherit',
      env: { PATH: `${path.join(root, 'bin')}:${process.env.PATH}`, ASSISTANT_SUBSCRIPTION_DATA_DIR: path.join(root, 'data'),
        ASSISTANT_SUBSCRIPTION_PORT: String(PORT), ASSISTANT_SUBSCRIPTION_TOKEN_FILE: path.join(root, 'token') }
    });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (await fetch(`${BASE}/healthz`).then((response) => response.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('server did not start');
  });
  afterAll(() => { server.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); });

  it('refuses requests without the token', async () => {
    expect((await call('/v1/accounts/a/login', {}, 'wrong')).status).toBe(401);
  });

  it('runs Claude with no tools, the stored sign-in and the prompt on stdin', async () => {
    seed('a', 'anthropic', { claudeAiOauth: { refreshToken: 'r1' } });
    const { status, body } = await complete('a', 'ok');
    expect(status).toBe(200);
    expect(JSON.parse(body.text)).toEqual({ kind: 'final', text: 'hi' });
    const args = readFileSync(path.join(log(), 'claude.args'), 'utf8').split('\n');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('mcp__*');
    expect(args).toContain('--strict-mcp-config');
    expect(args.join(' ')).not.toContain('group text');
    expect(readFileSync(path.join(log(), 'claude.stdin'), 'utf8')).toBe('group text');
    expect(JSON.parse(readFileSync(path.join(log(), 'claude.credential'), 'utf8')).claudeAiOauth.refreshToken).toBe('r1');
  });

  it('runs Codex in a no-network sandbox that denies its own credentials', async () => {
    seed('c', 'openai', { auth_mode: 'chatgpt', tokens: { refresh_token: 'r' } });
    const { body } = await complete('c', 'ok', 'openai');
    expect(JSON.parse(body.text).text).toBe('codex');
    const args = readFileSync(path.join(log(), 'codex.args'), 'utf8');
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args).toContain('default_permissions="assistant-no-access"');
    expect(args).toContain('network={ enabled=false }');
    expect(args).toMatch(/assistant-run-[^"]*"="deny"/);
    expect(args).toContain(`"${path.join(root, 'data')}"="deny"`);
  });

  it('lists a subscription\'s models through the signed-in client and keeps a refreshed sign-in', async () => {
    seed('m', 'openai', { auth_mode: 'chatgpt', tokens: { refresh_token: 'old' } });
    writeFileSync(path.join(log(), 'mode'), 'refresh');
    const listed = await call('/v1/accounts/m/models', { method: 'POST', body: JSON.stringify({ provider: 'openai' }) });
    expect(listed.body.models).toEqual([{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'max'] }]);
    expect(JSON.parse(readFileSync(stored('m', 'openai'), 'utf8')).tokens.refresh_token).toBe('rotated');
    expect((await call('/v1/accounts/never/models', { method: 'POST', body: JSON.stringify({ provider: 'openai' }) })).body.error)
      .toMatchObject({ kind: 'auth', code: 'subscription_not_signed_in' });
    writeFileSync(path.join(log(), 'mode'), 'signedout');
    expect((await call('/v1/accounts/m/models', { method: 'POST', body: JSON.stringify({ provider: 'openai' }) })).body.error)
      .toMatchObject({ kind: 'auth', code: 'subscription_signed_out' });
  });

  it('passes each effort level through, and never an unknown value', async () => {
    seed('fx', 'anthropic', { claudeAiOauth: { refreshToken: 'x' } });
    seed('fy', 'openai', { auth_mode: 'chatgpt', tokens: { refresh_token: 'r' } });
    await complete('fx', 'ok', 'anthropic', { effort: 'max' });
    const claude = readFileSync(path.join(log(), 'claude.args'), 'utf8').split('\n');
    expect(claude[claude.indexOf('--effort') + 1]).toBe('max');
    await complete('fy', 'ok', 'openai', { effort: 'xhigh' });
    expect(readFileSync(path.join(log(), 'codex.args'), 'utf8')).toContain('model_reasoning_effort="xhigh"');
    await complete('fy', 'ok', 'openai', { effort: 'x" -c evil="1' });
    const args = readFileSync(path.join(log(), 'codex.args'), 'utf8');
    expect(args).toContain('model_reasoning_effort="medium"');
    expect(args).not.toContain('evil');
  });

  it('keeps a refreshed sign-in', async () => {
    seed('b', 'anthropic', { claudeAiOauth: { refreshToken: 'old' } });
    await complete('b', 'refresh');
    expect(JSON.parse(readFileSync(stored('b', 'anthropic'), 'utf8')).claudeAiOauth.refreshToken).toBe('rotated');
    expect(statSync(stored('b', 'anthropic')).mode & 0o077).toBe(0);
  });

  it('reduces client failures to fixed codes without their output', async () => {
    seed('d', 'anthropic', { claudeAiOauth: { refreshToken: 'x' } });
    const limited = await complete('d', 'limit');
    expect(limited.status).toBe(502);
    expect(limited.body.error).toEqual({ kind: 'rate_limited', code: 'subscription_rate_limited', retryAfterSeconds: 300 });
    const signedOut = await complete('d', 'signedout');
    expect(signedOut.body.error).toMatchObject({ kind: 'auth', code: 'subscription_signed_out' });
    expect(JSON.stringify([limited.body, signedOut.body])).not.toContain('secret-token');
    expect((await complete('never-signed-in', 'ok')).body.error).toMatchObject({ kind: 'auth', code: 'subscription_not_signed_in' });
  });

  it('kills a hung client at the timeout', async () => {
    seed('e', 'anthropic', { claudeAiOauth: { refreshToken: 'x' } });
    const started = Date.now();
    const { body } = await complete('e', 'hang', 'anthropic', { timeoutMs: 200 });
    expect(body.error).toMatchObject({ kind: 'unavailable', code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('signs in through the provider link and code, ignoring other hosts, and keeps tokens private', async () => {
    const started = await call('/v1/accounts/f/login', { method: 'POST', body: JSON.stringify({ provider: 'anthropic' }) });
    expect(started.status).toBe(202);
    let state = started.body;
    for (let attempt = 0; attempt < 50 && state.status !== 'awaiting_user'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = (await call('/v1/accounts/f/login')).body;
    }
    expect(state).toMatchObject({ verificationUri: 'https://claude.ai/oauth/x?state=1', needsCode: true });
    expect((await call('/v1/accounts/f/login/code', { method: 'POST', body: JSON.stringify({ code: 'secret-refresh' }) })).status).toBe(202);
    for (let attempt = 0; attempt < 60 && state.status !== 'succeeded'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      state = (await call('/v1/accounts/f/login')).body;
    }
    expect(state).toMatchObject({ status: 'succeeded', identity: { email: 'a@example.com', planType: 'max' } });
    expect(JSON.stringify(state)).not.toContain('secret-refresh');
    expect(existsSync(stored('f', 'anthropic'))).toBe(true);
  });

  it('cancels a sign-in, and starting another replaces the open one', async () => {
    await call('/v1/accounts/g/login', { method: 'POST', body: JSON.stringify({ provider: 'anthropic' }) });
    expect((await call('/v1/accounts/g/login', { method: 'DELETE' })).body.status).toBe('cancelled');
    expect((await call('/v1/accounts/g/login/code', { method: 'POST', body: JSON.stringify({ code: 'x' }) })).status).toBe(409);
    expect((await call('/v1/accounts/g/login', { method: 'POST', body: JSON.stringify({ provider: 'anthropic' }) })).body.status).toBe('running');
    await call('/v1/accounts/g/login', { method: 'DELETE' });
  });

  it('removes an account and its stored sign-in, and rejects unsafe ids', async () => {
    seed('h', 'anthropic', { claudeAiOauth: { refreshToken: 'x' } });
    expect((await call('/v1/accounts/h', { method: 'DELETE' })).status).toBe(200);
    expect(existsSync(path.dirname(stored('h', 'anthropic')))).toBe(false);
    expect((await call('/v1/accounts/..%2F..', { method: 'DELETE' })).status).toBe(404);
  });
});
