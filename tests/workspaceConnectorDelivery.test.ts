import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceConnectorDelivery } from '../packages/workspace-connector-contracts/src';
import { deliverWorkspaceDelivery } from '../src/plugins/official/workspace-connector/hooks';

const future = '2099-01-01T00:00:00.000Z';

function delivery(
  target: WorkspaceConnectorDelivery['target'],
  idempotencyKey = 'generic-delivery-1'
): WorkspaceConnectorDelivery {
  return {
    protocolVersion: 1,
    deliveryId: '11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',
    target,
    action: { kind: 'reply', text: 'A neutral Workspace notification.' },
    idempotencyKey,
    expiresAt: future
  };
}

describe('Workspace connector outbound delivery', () => {
  it('delivers to an exact configured scope with a stable replay key', async () => {
    const sendText = vi.fn().mockResolvedValue({ messageId: 'wa-message-1' });
    const context = {
      configFor: vi.fn().mockResolvedValue({
        enabled: true,
        allowedCapabilities: [],
        deliveryChatId: '120363000000000000@g.us'
      }),
      sendText
    };
    const input = delivery({ kind: 'scope', scopeId: 'workspace-scope-1' });

    await expect(deliverWorkspaceDelivery(context, input)).resolves.toMatchObject({
      disposition: 'delivered',
      providerMessageId: 'wa-message-1'
    });
    await expect(deliverWorkspaceDelivery(context, input)).resolves.toMatchObject({
      disposition: 'delivered'
    });

    expect(context.configFor).toHaveBeenCalledWith('workspace-scope-1');
    expect(sendText).toHaveBeenCalledTimes(2);
    for (const call of sendText.mock.calls) {
      expect(call[0]).toBe('120363000000000000@g.us');
      expect(call[2]).toMatchObject({
        idempotencyKey: 'workspace:generic-delivery-1',
        waitForServerAck: true
      });
    }
  });

  it('fails closed for an unconfigured scope without sending', async () => {
    const sendText = vi.fn();
    const context = {
      configFor: vi.fn().mockResolvedValue({ enabled: true, allowedCapabilities: [] }),
      sendText
    };
    await expect(deliverWorkspaceDelivery(
      context,
      delivery({ kind: 'scope', scopeId: 'unbound-scope' })
    )).resolves.toMatchObject({
      disposition: 'terminal_failure',
      safeFailureCode: 'scope.unavailable'
    });
    expect(sendText).not.toHaveBeenCalled();
  });
});
