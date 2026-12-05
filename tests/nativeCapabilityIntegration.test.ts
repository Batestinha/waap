import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  callCloudFlow,
  cloudCompletions,
  validSignature,
  type CloudFlowBinding
} from '../src/platform/transport/cloudFlows';
import { nativeAccountOperation } from '../src/platform/whatsappControls/accountOperations';

const binding: CloudFlowBinding = {
  runtimeBindingId: 'fixture',
  phoneNumberId: '1234',
  wabaId: '5678',
  accessToken: 'test',
  verifyToken: 'verify',
  appSecret: 'fixture-secret',
  recipients: ['123456789'],
  graphVersion: 'v24.0'
};

describe('native WhatsApp integrations', () => {
  it('validates per-field privacy settings and rejects ambiguous timer values', () => {
    expect(
      nativeAccountOperation.safeParse({ kind: 'privacy.set', field: 'online', value: 'none' }).success
    ).toBe(false);
    expect(
      nativeAccountOperation.safeParse({ kind: 'privacy.set', field: 'readreceipts', value: 'none' }).success
    ).toBe(true);
    expect(nativeAccountOperation.safeParse({ kind: 'timer.set', seconds: 24 }).success).toBe(false);
  });
  it('sends a draft Flow with its token only to an allowed recipient', async () => {
    const request = vi.fn().mockResolvedValue(new Response('{"messages":[{"id":"receipt"}]}'));
    const a = {
      kind: 'send',
      flowId: '42',
      recipient: '123456789',
      mode: 'draft',
      screen: 'START',
      body: 'Choose',
      label: 'Open'
    } as const;
    await callCloudFlow(binding, a, 'token', request);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v24.0/1234/messages');
    expect(JSON.parse(init.body).interactive.action.parameters).toMatchObject({
      flow_id: '42',
      mode: 'draft',
      flow_token: 'token'
    });
    await expect(
      callCloudFlow(binding, { ...a, recipient: '999999999' }, 'token', request)
    ).rejects.toThrow('audience');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('validates exact webhook bytes and matches WABA and phone before decoding the reply', () => {
    const token = 'a'.repeat(64);
    const raw = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: '5678',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: '1234' },
                  messages: [
                    {
                      id: 'm1',
                      from: '123456789',
                      context: { id: 'parent' },
                      type: 'interactive',
                      interactive: {
                        type: 'nfm_reply',
                        nfm_reply: { response_json: JSON.stringify({ flow_token: token, answer: 'blue' }) }
                      }
                    }
                  ]
                }
              }
            ]
          }
        ]
      })
    );
    const signature = 'sha256=' + createHmac('sha256', binding.appSecret).update(raw).digest('hex');
    expect(validSignature(binding.appSecret, raw, signature)).toBe(true);
    expect(validSignature(binding.appSecret, Buffer.concat([raw, Buffer.from(' ')]), signature)).toBe(false);
    expect(cloudCompletions(raw, binding)).toEqual([
      { token, from: '123456789', messageId: 'm1', parentId: 'parent', answers: { answer: 'blue' } }
    ]);
    expect(cloudCompletions(raw, { ...binding, phoneNumberId: '999' })).toEqual([]);
  });
});
