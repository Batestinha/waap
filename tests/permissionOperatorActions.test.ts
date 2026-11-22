import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import { OPERATOR_CONSOLE_ACTIONS } from '../src/platform/operatorConsole/actionDefinitions';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

describe('operator-console permission actions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards the selected scope to the member inventory API', async () => {
    const server = Fastify();
    const permissionsView = vi.fn(async () => ({ scopeAccess: { rows: [{ identityId: 'ungranted-member' }] } }));
    createDefaultOperatorConsoleModules().find(module => module.manifest.id === 'access-permissions')!
      .registerRoutes(server, { operations: { permissionsView } } as never);
    try {
      const response = await server.inject('/api/v1/permissions?runtimeBindingId=runtime-1&scopeId=scope-1&filter=scope-1&locale=pt-PT');
      expect(response.statusCode).toBe(200);
      expect(permissionsView).toHaveBeenCalledWith({ runtimeBindingId: 'runtime-1', scopeId: 'scope-1', filter: 'scope-1', locale: 'pt-PT' });
      expect(response.json().scopeAccess.rows).toEqual([{ identityId: 'ungranted-member' }]);
    } finally { await server.close(); }
  });

  it('declares and dispatches canonical desired-state allow reconciliation', async () => {
    const reconcileAllows = vi.spyOn(PermissionManager.prototype, 'reconcileAllows').mockResolvedValue({
      ok: true,
      action: 'assistant.allowed',
      previousAction: 'assistant.previous',
      scopeId: 'scope-1',
      scopeName: 'Community',
      identityIds: ['identity-a', 'identity-b'],
      desiredCount: 2,
      createdCount: 0,
      updatedCount: 0,
      clearedCount: 0,
      currentActionClearedCount: 0,
      previousActionClearedCount: 0,
      unchangedCount: 2,
      changed: false,
      reasonStored: false
    });
    const operations = new OperatorConsoleOperationsService(runtimeDb() as never, {} as never);

    expect(OPERATOR_CONSOLE_ACTIONS.find((action) => action.id === 'permission.reconcileAllows')).toMatchObject({
      mutation: 'durable',
      dangerous: true,
      permission: 'permission.grant',
      confirmation: { required: true }
    });
    await expect(operations.executeOperatorConsoleAction('permission.reconcileAllows', {
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      action: 'assistant.allowed',
      previousAction: 'assistant.previous',
      identityIds: ['identity-b', 'identity-a', 'identity-b'],
      reason: 'Assistant access',
      confirm: true
    })).resolves.toMatchObject({
      ok: true,
      result: { changed: false, unchangedCount: 2 }
    });
    expect(reconcileAllows).toHaveBeenCalledWith({
      actorWid: 'topomare-018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a@system',
      scopeId: 'scope-1',
      action: 'assistant.allowed',
      previousAction: 'assistant.previous',
      identityIds: ['identity-a', 'identity-b'],
      reason: 'Assistant access'
    });
  });

  it('throws API errors for permission domain failures instead of reporting false success', async () => {
    vi.spyOn(PermissionManager.prototype, 'setOverride').mockResolvedValue({
      ok: false,
      reason: 'unknown-permission',
      action: 'missing.action'
    });
    const operations = new OperatorConsoleOperationsService(runtimeDb() as never, {} as never);

    await expect(operations.executeOperatorConsoleAction('permission.allow', {
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      targetWid: 'person@c.us',
      action: 'missing.action',
      confirm: true
    })).rejects.toMatchObject({
      statusCode: 404,
      message: 'Unknown permission action: missing.action.'
    });
  });
});

function runtimeDb() {
  return {
    runtimeBinding: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === 'runtime-1'
        ? {
            id: 'runtime-1',
            whatsAppSessionId: 'session-1',
            whatsAppAccountId: 'account-1',
            envFile: '.env.runtime-1'
          }
        : null)
    }
  };
}
