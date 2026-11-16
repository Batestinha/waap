import { I18nService } from '../src/platform/i18n';
import type { PluginDataStore } from '../packages/plugin-sdk/src/data-store';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type {
  WorkspaceConnectorDelivery,
  WorkspaceConnectorDeliveryV2
} from '../packages/workspace-connector-contracts/src';
import {
  deliverWorkspaceDelivery,
  deliverWorkspaceDeliveryV2
} from '../.cache/official-plugin-tests/workspace-connector/src/hooks';

const future = '2099-01-01T00:00:00.000Z';
function emptyDataStore(): PluginDataStore {
  return { get: vi.fn(async () => undefined), list: vi.fn(async () => []),
    set: vi.fn(async () => undefined), delete: vi.fn(async () => 0) };
}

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
      i18n: new I18nService(), dataStore: emptyDataStore(),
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
      i18n: new I18nService(), dataStore: emptyDataStore(),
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

  it('streams verified v2 media only to an exact chat covered by the managed scope', async () => {
    const bytes = Buffer.from('verified-gallery-preview');
    const input = mediaDelivery(bytes);
    const sendMedia = vi.fn(async (_chatId, file, options) => {
      expect(await readFile(file.path)).toEqual(bytes);
      expect(options).toMatchObject({
        idempotencyKey: 'workspace-v2:gallery-announcement-1',
        waitUntilMsgSent: true,
        waitForServerAck: true
      });
      return { messageId: 'wa-gallery-preview-1' };
    });
    const context = {
      i18n: new I18nService(), dataStore: emptyDataStore(),
      configFor: vi.fn().mockResolvedValue({ enabled: true, allowedCapabilities: [] }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'gallery@g.us',
        managementMode: 'MANAGE'
      }]),
      sendMedia
    };
    const client = {
      downloadGrantedMediaV2: vi.fn().mockResolvedValue(new Response(bytes, {
        headers: { 'content-length': String(bytes.length) }
      }))
    };

    await expect(deliverWorkspaceDeliveryV2(context, client, input)).resolves.toMatchObject({
      disposition: 'delivered',
      providerMessageId: 'wa-gallery-preview-1'
    });
    expect(sendMedia).toHaveBeenCalledWith(
      'gallery@g.us',
      expect.objectContaining({ filename: 'preview.jpg', mimeType: 'image/jpeg' }),
      expect.any(Object)
    );
  });

  it('never sends or acknowledges delivery when v2 media fails its digest grant', async () => {
    const expected = Buffer.from('expected');
    const sendMedia = vi.fn();
    const context = {
      i18n: new I18nService(), dataStore: emptyDataStore(),
      configFor: vi.fn().mockResolvedValue({ enabled: true, allowedCapabilities: [] }),
      coveredGroupsForScope: vi.fn().mockResolvedValue([{
        scopeId: 'scope-1', groupId: 'group-1', groupWid: 'gallery@g.us', managementMode: 'MANAGE'
      }]),
      sendMedia
    };
    const client = {
      downloadGrantedMediaV2: vi.fn().mockResolvedValue(new Response(Buffer.from('tampered'), {
        headers: { 'content-length': String(expected.length) }
      }))
    };

    await expect(deliverWorkspaceDeliveryV2(
      context,
      client,
      mediaDelivery(expected)
    )).resolves.toMatchObject({
      disposition: 'retryable_failure',
      safeFailureCode: 'whatsapp.send_failed'
    });
    expect(sendMedia).not.toHaveBeenCalled();
  });
});

// The pinned older plugin fixture supports media; it deliberately cannot receive
// the newly negotiated start_session action.
function mediaDelivery(bytes: Buffer): WorkspaceConnectorDeliveryV2 & {
  action: Extract<WorkspaceConnectorDeliveryV2['action'], { kind: 'media' }>;
} {
  return {
    protocolVersion: 2,
    deliveryId: 'delivery-v2-1',
    target: { kind: 'scope_chat', scopeId: 'scope-1', chatId: 'gallery@g.us' },
    action: {
      kind: 'media',
      caption: 'A neutral Workspace preview.',
      media: {
        grantId: '11111111-1111-4111-8111-111111111111',
        downloadUrl: 'https://workspace.example/v1/workspace-connector/v2/media-grants/11111111-1111-4111-8111-111111111111',
        bearerToken: 'x'.repeat(43),
        expiresAt: future,
        filename: 'preview.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex')
      }
    },
    idempotencyKey: 'gallery-announcement-1',
    expiresAt: future
  };
}
