import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperatorConsoleAuth } from '../src/platform/operatorConsole/auth';
import { loadOperatorConsoleConfig, OPERATOR_CONSOLE_SESSION_URL } from '../src/platform/operatorConsole/config';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

const OWNER = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const ORIGIN = 'https://wabp.topomare.de';
const SESSION = 's'.repeat(43);
const CSRF = 'c'.repeat(43);
const dirs: string[] = [];

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function server(onboardingMembers: (input: unknown, runtime: unknown) => Promise<unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-onboarding-members-'));
  dirs.push(dir);
  const config = loadOperatorConsoleConfig({ repoRoot: dir, env: {
    OPERATOR_CONSOLE_HOST: '127.0.0.1', TOPOMARE_OPERATOR_CONSOLE_ORIGIN: ORIGIN,
    TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID: OWNER, TOPOMARE_OPERATOR_CONSOLE_SESSION_URL: OPERATOR_CONSOLE_SESSION_URL
  } as NodeJS.ProcessEnv });
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
    schemaVersion: 1, applicationKey: 'operator-console', origin: ORIGIN, topomareUserId: OWNER,
    authorizationKind: 'owner', accountStatus: 'ACTIVE', permissions: { launch: true, full: true }
  }), { status: 200, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' } })) as unknown as typeof fetch;
  return createOperatorConsoleServer({
    config, auth: new OperatorConsoleAuth(config, fetchImpl),
    registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
    accountRuntimes: {} as never, operations: { onboardingMembers } as never
  });
}

const headers = {
  host: new URL(ORIGIN).host, origin: ORIGIN,
  cookie: `__Host-topomare-session=${SESSION}; __Host-topomare-csrf=${CSRF}`, 'x-topomare-csrf': CSRF
};
const url = '/api/v1/plugins/official.onboarding/scope-1/members?runtimeBindingId=binding-1';

describe('onboarding Members card routes', () => {
  it('reads the state and forwards each change with the scope and runtime binding', async () => {
    const onboardingMembers = vi.fn(async (input: unknown) => ({ ok: input }));
    const app = server(onboardingMembers);
    expect((await app.inject({ method: 'GET', url, headers })).json()).toEqual({ ok: { scopeId: 'scope-1', operation: 'inspect' } });
    for (const body of [{ operation: 'startCatchUp', count: 65 }, { operation: 'stopCatchUp' }, { operation: 'resend', identityId: 'identity-1' }]) {
      const response = await app.inject({ method: 'POST', url, headers, payload: body });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: { ...body, scopeId: 'scope-1' } });
    }
    expect(onboardingMembers.mock.calls.map(call => call[1])).toEqual(Array(4).fill({ runtimeBindingId: 'binding-1' }));
    await app.close();
  });

  it('refuses malformed changes before reaching the plugin', async () => {
    const onboardingMembers = vi.fn(async () => ({}));
    const app = server(onboardingMembers);
    for (const body of [{ operation: 'startCatchUp' }, { operation: 'startCatchUp', count: 0 }, { operation: 'inspect' },
      { operation: 'resend', identityId: '' }, { operation: 'stopCatchUp', scopeId: 'other' }]) {
      const response = await app.inject({ method: 'POST', url, headers, payload: body });
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(onboardingMembers).not.toHaveBeenCalled();
    // Without a session (or its CSRF token) the console refuses before routing.
    expect([401, 403]).toContain((await app.inject({ method: 'POST', url, headers: { host: headers.host }, payload: { operation: 'stopCatchUp' } })).statusCode);
    await app.close();
  });
});
