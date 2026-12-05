import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { AI_ACCOUNTS_API, AI_ROUTING_API, AI_ROUTING_PATH } from './aiRoutingContract';
import type { AssistantAccountsService } from './assistantAccountsService';
import type { OperatorConsoleModule } from './moduleRegistry';

const id = z.object({ accountId: z.string().min(1) });

function registerAccounts(server: FastifyInstance, accounts: AssistantAccountsService) {
  for (const base of [AI_ACCOUNTS_API, '/api/v1/plugins/official.nl-assistant/accounts']) {
    server.get(base, async () =>
      accounts.list()
    );
    server.post(base, async (request) =>
      accounts.create(request.body)
    );
    server.put(base + '/order', async (request) =>
      accounts.reorder(request.body)
    );
    server.put(base + '/budget', async (request) =>
      accounts.setBudget(request.body)
    );
    server.patch(base + '/:accountId', async (request) =>
      accounts.update(id.parse(request.params).accountId, request.body)
    );
    server.delete(base + '/:accountId', async (request) =>
      accounts.remove(id.parse(request.params).accountId)
    );
    server.get(base + '/:accountId/models', async (request) =>
      accounts.models(id.parse(request.params).accountId, z.object({ model: z.string().optional() }).parse(request.query).model)
    );
    server.put(base + '/:accountId/model-tier', async request => accounts.assignTier(id.parse(request.params).accountId, request.body));
    server.post(base + '/:accountId/benchmark', async request => accounts.benchmark(id.parse(request.params).accountId, request.body));
    server.post(base + '/:accountId/login', async (request) =>
      accounts.startLogin(id.parse(request.params).accountId)
    );
    server.get(base + '/:accountId/login', async (request) =>
      accounts.loginState(id.parse(request.params).accountId)
    );
    server.post(base + '/:accountId/login/code', async (request) =>
      accounts.submitLoginCode(id.parse(request.params).accountId, request.body)
    );
    server.delete(base + '/:accountId/login', async (request) =>
      accounts.cancelLogin(id.parse(request.params).accountId)
    );
    server.post(base + '/:accountId/test', async (request) =>
      accounts.test(id.parse(request.params).accountId)
    );
  }
}

export function aiRoutingModule(): OperatorConsoleModule {
  return {
    manifest: {
      id: 'ai-routing', title: 'AI Routing', description: 'Shared AI accounts, budgets and effective routes.',
      navOrder: 20, permissions: ['operator_console.read', 'bot.runtime.manage'], actions: [],
      pages: [{ id: 'ai-routing', title: 'AI Routing', navLabel: 'AI Routing', path: AI_ROUTING_PATH, apiPath: AI_ACCOUNTS_API,
        description: 'Manage shared model accounts and preview model routing for Shared Settings.',
        renderer: 'aiRouting', runtimeContext: 'hidden', order: 32, mutation: 'durable', permission: 'bot.runtime.manage' }]
    },
    registerRoutes(server, deps) {
      registerAccounts(server, deps.operations.assistantAccounts);
      server.get(AI_ROUTING_API + '/preview', request => deps.operations.aiRoutingPreview(request.query));
    }
  };
}
