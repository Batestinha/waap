import { expect, it, vi } from 'vitest';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';

it('accepts a complete maximum-size avatar edit while bounding the bot request', async () => {
  const config = loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: {} });
  const origin = 'http://localhost:3100';
  const change = vi.fn(async () => ({ id: 'one' }));
  const server = createOperatorConsoleServer({
    config,
    auth: {
      originForHost: () => origin, browserAuthRoute: () => null, registerRoutes: () => undefined,
      authenticateRequest: async () => ({ permissions: { full: true }, operatorId: 'owner' }),
      requireCsrf: () => undefined
    } as never,
    operations: { botDirectory: { change }, auditOperatorConsoleSystemAction: vi.fn() } as never,
    accountRuntimes: {} as never, registry: { registerRoutes: () => undefined } as never, controlCatalog: {} as never
  });
  try {
    const payload = { action: 'edit', botId: 'one', name: 'Bot', revision: 1,
      avatar: 'data:image/jpeg;base64,' + 'A'.repeat(500_000) };
    const request = { method: 'POST' as const, url: '/api/v1/bots', headers: { origin } };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(config.maxBodyBytes);
    expect((await server.inject({ ...request, payload })).statusCode).toBe(200);
    expect(change).toHaveBeenCalledWith(payload, 'owner');
    const oversized = { ...payload, avatar: 'A'.repeat(512 * 1024) };
    expect((await server.inject({ ...request, payload: oversized })).statusCode).toBe(413);
    expect(change).toHaveBeenCalledTimes(1);
  } finally { await server.close(); }
});
