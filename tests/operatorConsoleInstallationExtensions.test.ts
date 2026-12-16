import { describe, expect, it, vi } from 'vitest';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { OperatorConsoleModuleRegistry } from '../src/platform/operatorConsole/moduleRegistry';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';

describe('installation extensions', () => {
  it('requires a full operator and CSRF without requiring a runtime', async () => {
    const controls = vi.fn(async () => []);
    const invoke = vi.fn(async () => ({ notice: 'Saved' }));
    const pluginOperation = vi.fn();
    const origin = 'http://console.test';
    const csrf = vi.fn();
    const server = createOperatorConsoleServer({
      config: { allowedOrigins: [origin], canonicalOrigin: origin, repoRoot: process.cwd(), maxBodyBytes: 64_000 } as never,
      auth: {
        originForHost: () => origin, browserAuthRoute: () => null, registerRoutes: () => undefined,
        authenticateRequest: async (request: { headers: Record<string, unknown> }) => ({
          operatorId: 'owner', permissions: { full: request.headers['x-test-full'] === 'true' }
        }),
        requireCsrf: csrf
      } as never,
      registry: new OperatorConsoleModuleRegistry(createDefaultOperatorConsoleModules()),
      accountRuntimes: {} as never,
      operations: { installationExtensions: { controls, invoke }, pluginOperation } as never
    });
    try {
      const headers = { host: 'console.test', origin, 'x-test-full': 'true' };
      const controlsUrl = '/api/v1/operator-console/plugins/example.access/extensions/account-access/controls';
      const url = '/api/v1/plugins/example.access/installation/operations/change?consoleExtension=account-access&target=installation&targetId=installation';
      expect((await server.inject({ url: controlsUrl, headers: { ...headers, 'x-test-full': 'false' } })).statusCode).toBe(403);
      expect(controls).not.toHaveBeenCalled();
      expect((await server.inject({ url: controlsUrl, headers })).json()).toEqual({ controls: [] });
      expect(controls).toHaveBeenCalledWith('example.access', 'account-access');
      const payload = { botId: 'bot-1', revision: 1, mode: 'disabled', runtimeBindingId: '' };
      expect((await server.inject({ method: 'POST', url, headers: { ...headers, 'x-test-full': 'false' }, payload })).statusCode).toBe(403);
      expect(invoke).not.toHaveBeenCalled();
      csrf.mockImplementationOnce(() => { throw Object.assign(new Error('CSRF required'), { statusCode: 403 }); });
      expect((await server.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(403);
      expect(invoke).not.toHaveBeenCalled();
      expect((await server.inject({ method: 'POST', url, headers, payload })).json()).toEqual({ notice: 'Saved' });
      expect(invoke).toHaveBeenCalledWith('example.access', 'account-access', 'change',
        { botId: 'bot-1', revision: 1, mode: 'disabled' }, 'owner', false);
      expect(pluginOperation).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });
});
