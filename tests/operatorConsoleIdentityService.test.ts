import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

describe('operator-console authoritative synthetic actor identity', () => {
  it('creates and refreshes the synthetic actor through IdentityAddressService', async () => {
    const auditCreate = vi.fn(async () => ({}));
    const db = { auditLog: { create: auditCreate } };
    const identityAddresses = new IdentityAddressTestDouble([{
      wid: 'operator-console@system',
      identityId: 'operator-console-actor'
    }]);
    const ensureIdentity = vi.spyOn(identityAddresses, 'ensureIdentity');
    const operations = new OperatorConsoleOperationsService(
      db as never,
      {} as never,
      process.cwd(),
      { identityAddresses }
    );

    await operations.auditOperatorConsoleSystemAction('test.identity.path');

    expect(ensureIdentity).toHaveBeenCalledWith('operator-console@system', 'Operator Console');
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorIdentityId: 'operator-console-actor',
        action: 'operator_console.action'
      })
    });
    expect(db).not.toHaveProperty('waIdentity');
  });

  it('persists descriptor control actions without storing submitted values', async () => {
    const auditCreate = vi.fn(async () => ({}));
    const db = { auditLog: { create: auditCreate } };
    const identityAddresses = new IdentityAddressTestDouble([{
      wid: 'operator-console@system',
      identityId: 'operator-console-actor'
    }]);
    const operations = new OperatorConsoleOperationsService(
      db as never,
      {} as never,
      process.cwd(),
      { identityAddresses }
    );

    await operations.auditOperatorConsoleControlChange({
      auditAction: 'operator_console.plugin_config.update',
      controlId: 'plugin.example.secret',
      plane: 'plugin-scope-config',
      storageKind: 'plugin-scope-config',
      runtimeBindingId: 'runtime-1',
      scopeId: 'scope-1',
      clear: true,
      sensitive: true
    });

    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        actorIdentityId: 'operator-console-actor',
        scopeId: 'scope-1',
        action: 'operator_console.plugin_config.update',
        targetJson: {
          controlId: 'plugin.example.secret',
          plane: 'plugin-scope-config',
          storageKind: 'plugin-scope-config',
          runtimeBindingId: 'runtime-1',
          scopeId: 'scope-1'
        },
        metadataJson: {
          source: 'operator-console',
          operation: 'clear',
          sensitiveValueOmitted: true
        }
      }
    });
  });
});
