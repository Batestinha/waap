import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { AI_ACCOUNTS_API, AI_ROUTING_API } from '../src/platform/operatorConsole/aiRoutingContract';
import { aiRoutingModule } from '../src/platform/operatorConsole/aiRoutingModule';
import { machineReadApiAllowed } from '../src/platform/operatorConsole/machineRead';
import type { OperatorConsoleModuleRouteDeps } from '../src/platform/operatorConsole/moduleRegistry';
import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';

const legacy = '/api/v1/plugins/official.nl-assistant/accounts';

describe('installation AI routing console', () => {
  it('declares an Installation page that opens before a runtime exists and protects its APIs from the machine reader', () => {
    const page = workspacePresentation(aiRoutingModule().manifest).pages[0];
    expect(page).toMatchObject({ path: '/settings/ai-routing', workspace: { id: 'installation' }, runtimeContext: 'hidden', renderer: 'aiRouting' });
    for (const path of [AI_ACCOUNTS_API, legacy, AI_ROUTING_API + '/preview']) {
      expect(machineReadApiAllowed('GET', path)).toBe(false);
      expect(machineReadApiAllowed('POST', path)).toBe(false);
    }
  });

  it('serves the same account operations on the canonical and legacy paths', async () => {
    const server = Fastify();
    const accountService = {
      list: vi.fn(), create: vi.fn(), update: vi.fn(), reorder: vi.fn(), setBudget: vi.fn(), remove: vi.fn(),
      models: vi.fn(), startLogin: vi.fn(), loginState: vi.fn(), submitLoginCode: vi.fn(), cancelLogin: vi.fn(), test: vi.fn()
    };
    for (const fn of Object.values(accountService)) fn.mockResolvedValue({ ok: true });
    const preview = vi.fn().mockResolvedValue({ routes: [] });
    aiRoutingModule().registerRoutes(server, { operations: { assistantAccounts: accountService, aiRoutingPreview: preview } } as unknown as OperatorConsoleModuleRouteDeps);
    try {
      for (const base of [legacy, AI_ACCOUNTS_API]) {
        for (const [method, suffix] of [
          ['GET', ''], ['POST', ''], ['PUT', '/order'], ['PUT', '/budget'], ['PATCH', '/abc'], ['DELETE', '/abc'],
          ['GET', '/abc/models'], ['POST', '/abc/login'], ['GET', '/abc/login'], ['POST', '/abc/login/code'],
          ['DELETE', '/abc/login'], ['POST', '/abc/test']
        ] as const) {
          expect((await server.inject({ method, url: base + suffix, ...(['POST', 'PUT', 'PATCH'].includes(method) ? { payload: { sample: true } } : {}) })).json()).toEqual({ ok: true });
        }
      }
      for (const fn of Object.values(accountService)) expect(fn).toHaveBeenCalledTimes(2);
      expect(accountService.submitLoginCode).toHaveBeenCalledWith('abc', { sample: true });
      expect((await server.inject({ url: AI_ROUTING_API + '/preview?sourceLocale=en' })).json()).toEqual({ routes: [] });
      expect(preview).toHaveBeenCalledWith(expect.objectContaining({ sourceLocale: 'en' }));
    } finally { await server.close(); }
  });
});
