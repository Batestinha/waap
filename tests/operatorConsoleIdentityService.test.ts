import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

const ownerUserId = '018fd3dd-7f55-7c33-b2c7-66c6f7f14d2a';
const ownerActorWid = `topomare-${ownerUserId}@system`;

describe('operator-console authoritative Topomare actor identity', () => {
  it('creates and refreshes the central owner actor through IdentityAddressService', async () => {
    const auditCreate = vi.fn(async () => ({}));
    const db = { auditLog: { create: auditCreate } };
    const identityAddresses = new IdentityAddressTestDouble([{
      wid: ownerActorWid,
      identityId: 'operator-console-actor'
    }]);
    const ensureIdentity = vi.spyOn(identityAddresses, 'ensureIdentity');
    const operations = new OperatorConsoleOperationsService(
      db as never,
      {} as never,
      process.cwd(),
      { identityAddresses, operatorConsoleOwnerUserId: ownerUserId }
    );

    await operations.auditOperatorConsoleSystemAction('test.identity.path');

    expect(ensureIdentity).toHaveBeenCalledWith(ownerActorWid, 'Topomare owner');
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
      wid: ownerActorWid,
      identityId: 'operator-console-actor'
    }]);
    const operations = new OperatorConsoleOperationsService(
      db as never,
      {} as never,
      process.cwd(),
      { identityAddresses, operatorConsoleOwnerUserId: ownerUserId }
    );

    await operations.auditOperatorConsoleControlChange({
      auditAction: 'operator_console.plugin_config.update',
      controlId: 'plugin.example.secret',
      plane: 'plugin-profile-config',
      storageKind: 'plugin-profile-config',
      runtimeBindingId: 'runtime-1',
      unitId: 'scope-1',
      clear: true,
      sensitive: true
    });

    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        actorIdentityId: 'operator-console-actor',
        unitId: 'scope-1',
        action: 'operator_console.plugin_config.update',
        targetJson: {
          controlId: 'plugin.example.secret',
          plane: 'plugin-profile-config',
          storageKind: 'plugin-profile-config',
          runtimeBindingId: 'runtime-1',
          unitId: 'scope-1'
        },
        metadataJson: {
          source: 'operator-console',
          topomareUserId: ownerUserId,
          operation: 'clear',
          sensitiveValueOmitted: true
        }
      }
    });
  });
});
