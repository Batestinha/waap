import { describe, expect, it, vi } from 'vitest';
import { messageSearchPattern, messageSearchSnippet, usesRecentMessageWindow } from '../src/platform/chatArchive/operatorMessageSearch';
import { createOperatorConsoleServer } from '../src/platform/operatorConsole/server';
import { loadOperatorConsoleConfig } from '../src/platform/operatorConsole/config';
import { OperatorConsoleAuthenticationError } from '../src/platform/operatorConsole/authProvider';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { loadConfig } from '../src/platform/config/runtimeConfig';

describe('Chats message search', () => {
  it('escapes SQL wildcard characters and preserves the original matched spelling and accents', () => {
    expect(messageSearchPattern('50%_\\ok')).toBe('%50\\%\\_\\\\ok%');
    expect(messageSearchSnippet('Rui escreveu Não e saiu.', 'não')).toEqual({
      before: 'Rui escreveu ', match: 'Não', after: ' e saiu.'
    });
    expect(messageSearchSnippet('Não', 'nao').match).toBe('');
    expect(usesRecentMessageWindow('áé')).toBe(true);
    expect(usesRecentMessageWindow('%abc_')).toBe(false);
    expect(usesRecentMessageWindow('a_b')).toBe(true);
  });

  it('requires an operator session, resolves the crew on the server and rejects a viewer from another crew', async () => {
    const db = {
      runtimeBinding: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'missing' ? null : { id: where.id, whatsAppSessionId: where.id, whatsAppAccountId: where.id + '-account' })
      },
      botSetting: { findUnique: vi.fn(async () => ({ valueJson: {
        crews: [{ id: 'crew', employerBindingId: 'owner', workers: [{ bindingId: 'worker' }] },
          { id: 'other-crew', employerBindingId: 'outsider', workers: [] }]
      } })) },
      scopeAccountTransfer: { findMany: vi.fn(async () => []) }
    };
    const runtime = loadConfig({
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
      SECRET_ENCRYPTION_KEY: '0'.repeat(64), WHATSAPP_ACCOUNT_ID: 'owner-account', RUNTIME_BINDING_ID: 'owner'
    });
    const archive = {
      operatorMessageSearch: vi.fn(async () => ({ items: [], nextCursor: null, total: 0, recent: false }))
    };
    const operations = new OperatorConsoleOperationsService(db as never, runtime);
    vi.spyOn(operations, 'databaseStatus').mockResolvedValue({ ok: true } as never);
    vi.spyOn(operations as unknown as { chatArchiveForRuntime(): typeof archive }, 'chatArchiveForRuntime').mockReturnValue(archive);
    const authenticateRequest = vi.fn()
      .mockRejectedValueOnce(new OperatorConsoleAuthenticationError(401, 'Sign in.'))
      .mockResolvedValueOnce({ authorizationKind: 'machine-e2e', permissions: { full: false }, operatorId: 'machine' })
      .mockResolvedValue({ permissions: { full: true }, operatorId: 'local:operator' });
    const server = createOperatorConsoleServer({
      config: loadOperatorConsoleConfig({ repoRoot: process.cwd(), env: {} }),
      auth: { originForHost: () => 'http://localhost:3100', browserAuthRoute: () => null,
        registerRoutes: () => undefined, authenticateRequest } as never,
      operations, accountRuntimes: {} as never, registry: { registerRoutes: () => undefined } as never,
      controlCatalog: {} as never
    });
    const url = '/api/v1/whatsapp/message-search?crewId=crew&query=route&chatId=walk%40g.us';
    try {
      expect((await server.inject({ url })).statusCode).toBe(401);
      expect((await server.inject({ url })).statusCode).toBe(403);
      expect((await server.inject({ url: url + '&viewerBindingId=outsider' })).statusCode).toBe(403);
      expect((await server.inject({ url: url + '&cursor=invalid' })).statusCode).toBe(400);
      expect(archive.operatorMessageSearch).not.toHaveBeenCalled();
      const response = await server.inject({ url: url + '&viewerBindingId=worker' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(archive.operatorMessageSearch).toHaveBeenCalledExactlyOnceWith({
        query: 'route', bindings: ['owner', 'worker'], chatId: 'walk@g.us', viewer: 'worker', cursor: undefined
      });
    } finally {
      await server.close();
    }
  });
});
