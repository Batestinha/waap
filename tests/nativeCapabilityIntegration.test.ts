import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { NativeRequestPacer, acquireCurrentNativeOperationSlot, runWithNativeOperationClock } from '../src/platform/transport/nativeRequestPacer';
import {
  callCloudFlow,
  cloudCompletions,
  validSignature,
  type CloudFlowBinding
} from '../src/platform/transport/cloudFlows';
import { nativeAccountOperation } from '../src/platform/whatsappControls/accountOperations';

it('paces nested Baileys requests only while the host operation is active', async () => {
  const grant = vi.fn(async () => {});
  expect(acquireCurrentNativeOperationSlot()).toBeUndefined();
  let finish!: () => void;
  let later!: Promise<void>;
  await runWithNativeOperationClock(grant, async () => {
    await acquireCurrentNativeOperationSlot();
    await acquireCurrentNativeOperationSlot();
    later = new Promise<void>(resolve => { finish = resolve; }).then(() => {
      expect(acquireCurrentNativeOperationSlot()).toBeUndefined();
    });
  });
  finish(); await later;
  expect(grant).toHaveBeenCalledTimes(2);
});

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
  it('requires a new grant after waiting and stops on Redis failure', async () => {
    const evalGrant = vi
      .fn()
      .mockResolvedValueOnce(2900)
      .mockResolvedValueOnce(200)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error('clock offline'));
    const wait = vi.fn().mockResolvedValue(undefined);
    const pacer = new NativeRequestPacer({ eval: evalGrant }, wait);
    await pacer.acquire();
    expect(wait.mock.calls).toEqual([[2900], [200]]);
    expect(evalGrant.mock.calls.every((args: unknown[]) => args.at(-1) === 3000)).toBe(true);
    await expect(pacer.acquire()).rejects.toThrow('offline');
  });
  it('validates per-field privacy settings and rejects ambiguous timer values', () => {
    expect(
      nativeAccountOperation.safeParse({ kind: 'privacy.set', field: 'online', value: 'none' }).success
    ).toBe(false);
    expect(
      nativeAccountOperation.safeParse({ kind: 'privacy.set', field: 'readreceipts', value: 'none' }).success
    ).toBe(true);
    expect(nativeAccountOperation.safeParse({ kind: 'timer.set', seconds: 24 }).success).toBe(false);
  });
  it('paces a draft Flow and delivers its token only to an allowed recipient', async () => {
    const request = vi.fn().mockResolvedValue(new Response('{"messages":[{"id":"receipt"}]}'));
    const acquire = vi.fn().mockResolvedValue(undefined);
    const a = {
      kind: 'send',
      flowId: '42',
      recipient: '123456789',
      mode: 'draft',
      screen: 'START',
      body: 'Choose',
      label: 'Open'
    } as const;
    await callCloudFlow(binding, a, 'token', acquire, request);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v24.0/1234/messages');
    expect(JSON.parse(init.body).interactive.action.parameters).toMatchObject({
      flow_id: '42',
      mode: 'draft',
      flow_token: 'token'
    });
    await expect(
      callCloudFlow(binding, { ...a, recipient: '999999999' }, 'token', acquire, request)
    ).rejects.toThrow('audience');
    expect(acquire).toHaveBeenCalledTimes(1);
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
