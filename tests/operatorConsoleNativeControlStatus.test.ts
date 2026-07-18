import { describe, expect, it } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

interface PrivateOperationOverrides {
  nativeControlAvailabilityForTarget(): Promise<{ enabled: boolean }>;
  executeRuntimeBridgeActionForBinding(): Promise<unknown>;
  recordNativeControlAudit(): Promise<void>;
}

describe('operator console native control status', () => {
  it('marks lifecycle-step failures as partial native control mutations', async () => {
    const operations = new OperatorConsoleOperationsService({} as never, {} as never);
    const privateOverrides = operations as unknown as PrivateOperationOverrides;
    const result = {
      controlId: 'group.dismantle',
      chatId: 'group@g.us',
      steps: [
        { name: 'leaveGroup', status: 'succeeded' },
        { name: 'deleteChat', status: 'failed', message: 'delete rejected' }
      ],
      removedParticipantWids: [],
      failedParticipantRemovals: [],
      communityUnlinked: false,
      left: true,
      chatDeleted: false,
      chatDeleteFailed: 'delete rejected'
    };

    privateOverrides.nativeControlAvailabilityForTarget = async () => ({ enabled: true });
    privateOverrides.executeRuntimeBridgeActionForBinding = async () => result;
    privateOverrides.recordNativeControlAudit = async () => undefined;

    await expect(operations.mutateNativeControl({
      runtimeBindingId: 'runtime-1',
      chatId: 'group@g.us',
      controlId: 'group.dismantle',
      value: {},
      confirm: true
    })).resolves.toMatchObject({
      controlId: 'group.dismantle',
      chatId: 'group@g.us',
      status: 'partial',
      result
    });
  });
});
