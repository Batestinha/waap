import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

interface PrivateOperationOverrides {
  nativeControlAvailabilityForTarget(
    runtimeBindingId: string,
    chatId: string,
    controlId: string
  ): Promise<{ enabled: boolean }>;
  executeRuntimeBridgeActionForBinding(
    actionId: string,
    body: unknown,
    runtimeBindingId: string
  ): Promise<unknown>;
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

  it('audits a bridge mutation failure with bounded safe metadata and rethrows the original error', async () => {
    const auditCreate = vi.fn(async (_input: unknown) => ({ id: 'audit-1' }));
    const operations = new OperatorConsoleOperationsService({
      groupRegistry: {
        findUnique: vi.fn(async () => null)
      },
      auditLog: {
        create: auditCreate
      }
    } as never, {} as never);
    const privateOverrides = operations as unknown as PrivateOperationOverrides;
    const retryAt = new Date('2026-08-14T12:00:00.000Z');
    const bridgeError = Object.assign(
      new Error(
        'Participant 351911111111@s.whatsapp.net failed. daemon response body: '
        + '{"token":"must-not-enter-audit","detail":"private daemon content"}'
      ),
      {
        code: 'rate_overlimit',
        statusCode: 429,
        retryAfterMs: 2_500,
        retryAt,
        participantWid: '351911111111@s.whatsapp.net',
        cause: {
          token: 'cause-secret',
          body: 'raw daemon body'
        }
      }
    );

    privateOverrides.nativeControlAvailabilityForTarget = async () => ({ enabled: true });
    privateOverrides.executeRuntimeBridgeActionForBinding = async () => {
      throw bridgeError;
    };

    await expect(operations.mutateNativeControl({
      runtimeBindingId: 'runtime-1',
      chatId: 'group@g.us',
      controlId: 'group.subject',
      value: 'Updated group'
    })).rejects.toBe(bridgeError);

    expect(auditCreate).toHaveBeenCalledWith({
      data: {
        action: 'whatsapp.native_control.failed',
        targetJson: {
          runtimeBindingId: 'runtime-1',
          chatId: 'group@g.us',
          controlId: 'group.subject'
        },
        metadataJson: {
          code: 'rate_overlimit',
          statusCode: 429,
          message: 'Participant [whatsapp-id] failed. response body=[omitted]',
          retryAfterMs: 2_500,
          retryAt: retryAt.toISOString()
        }
      }
    });
    const serializedAudit = JSON.stringify(auditCreate.mock.calls);
    expect(serializedAudit).not.toContain('351911111111@s.whatsapp.net');
    expect(serializedAudit).not.toContain('must-not-enter-audit');
    expect(serializedAudit).not.toContain('cause-secret');
    expect(serializedAudit).not.toContain('private daemon content');
    expect(serializedAudit).not.toContain('raw daemon body');
    expect(serializedAudit).not.toContain('participantWid');
    expect(serializedAudit).not.toContain('cause');
  });

  it('audits each failed bulk target and continues when continueOnError is enabled', async () => {
    const auditCreate = vi.fn(async (_input: unknown) => ({ id: 'audit-1' }));
    const operations = new OperatorConsoleOperationsService({
      groupRegistry: {
        findUnique: vi.fn(async () => null)
      },
      auditLog: {
        create: auditCreate
      }
    } as never, {} as never);
    const privateOverrides = operations as unknown as PrivateOperationOverrides;
    const executedChatIds: string[] = [];

    privateOverrides.nativeControlAvailabilityForTarget = async () => ({ enabled: true });
    privateOverrides.executeRuntimeBridgeActionForBinding = async (_actionId, body) => {
      const chatId = (body as { chatId: string }).chatId;
      executedChatIds.push(chatId);
      if (chatId === 'first@g.us') {
        throw Object.assign(new Error('Provider is cooling down.'), {
          code: 'rate_overlimit',
          statusCode: 429,
          retryAfterMs: 1_000
        });
      }
      return { status: 'succeeded' };
    };

    await expect(operations.bulkMutateNativeControl({
      runtimeBindingId: 'runtime-1',
      controlId: 'group.subject',
      targetChatIds: ['first@g.us', 'second@g.us'],
      value: 'Updated group',
      continueOnError: true
    })).resolves.toMatchObject({
      results: [
        { chatId: 'first@g.us', status: 'failed' },
        { chatId: 'second@g.us', status: 'succeeded' }
      ]
    });

    expect(executedChatIds).toEqual(['first@g.us', 'second@g.us']);
    const auditRows = auditCreate.mock.calls.map(([input]) => (input as {
      data: { action: string; targetJson?: unknown; metadataJson?: unknown };
    }).data);
    const failureAudit = auditRows.find((row) => row.action === 'whatsapp.native_control.bulk.target_failed');
    expect(failureAudit).toEqual({
      action: 'whatsapp.native_control.bulk.target_failed',
      targetJson: {
        bulkId: expect.any(String),
        runtimeBindingId: 'runtime-1',
        chatId: 'first@g.us',
        controlId: 'group.subject'
      },
      metadataJson: {
        code: 'rate_overlimit',
        statusCode: 429,
        message: 'Provider is cooling down.',
        retryAfterMs: 1_000
      }
    });
    expect(auditRows.filter((row) => row.action === 'whatsapp.native_control.bulk.target_failed')).toHaveLength(1);
    expect(auditRows.filter((row) => row.action === 'whatsapp.native_control.bulk.target_mutated')).toHaveLength(1);
  });

  it('audits the failed bulk target and stops when continueOnError is disabled', async () => {
    const auditCreate = vi.fn(async (_input: unknown) => ({ id: 'audit-1' }));
    const operations = new OperatorConsoleOperationsService({
      groupRegistry: {
        findUnique: vi.fn(async () => null)
      },
      auditLog: {
        create: auditCreate
      }
    } as never, {} as never);
    const privateOverrides = operations as unknown as PrivateOperationOverrides;
    const executedChatIds: string[] = [];

    privateOverrides.nativeControlAvailabilityForTarget = async () => ({ enabled: true });
    privateOverrides.executeRuntimeBridgeActionForBinding = async (_actionId, body) => {
      const chatId = (body as { chatId: string }).chatId;
      executedChatIds.push(chatId);
      throw Object.assign(new Error('Bridge rejected the target.'), { statusCode: 502 });
    };

    await expect(operations.bulkMutateNativeControl({
      runtimeBindingId: 'runtime-1',
      controlId: 'group.subject',
      targetChatIds: ['first@g.us', 'second@g.us'],
      value: 'Updated group',
      continueOnError: false
    })).resolves.toMatchObject({
      results: [
        { chatId: 'first@g.us', status: 'failed' }
      ]
    });

    expect(executedChatIds).toEqual(['first@g.us']);
    const auditRows = auditCreate.mock.calls.map(([input]) => (input as {
      data: { action: string };
    }).data);
    expect(auditRows.filter((row) => row.action === 'whatsapp.native_control.bulk.target_failed')).toHaveLength(1);
  });
});
