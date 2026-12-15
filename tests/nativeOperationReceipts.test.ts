import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeNativePrompt, nativePromptSchema } from '../src/platform/whatsappControls/nativePrompts';
import { nativeWebMessageSchema } from '../src/platform/whatsappControls/nativeWebMessages';
import {
  nativeCapabilityCatalog,
  requireNativeOperation
} from '../src/platform/whatsappControls/nativeCapabilityCatalog';
import { executeNativeOnce, nativeDispatchSentNothing } from '../src/platform/operatorConsole/nativeOperationReceipt';
import { TransportDeliveryError, TransportProviderUnavailableError, TransportRateLimitError } from '../src/platform/transport/transportErrors';
import { PrivateMessageHeldError } from '../src/platform/transport/privateMessageSafety';
import { TransportCapabilityError } from '../src/platform/transport/router';
import { registerCloudFlowRoutes } from '../src/platform/operatorConsole/cloudFlowRoutes';
import { flowToken, type CloudFlowBinding } from '../src/platform/transport/cloudFlows';
import { PRIVATE_MESSAGE_SAFETY_SETTING_KEY } from '../src/platform/config/configModel';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  MemoryPrivateMessageSafetyStore,
  PrivateMessageSafety
} from '../src/platform/transport/privateMessageSafety';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe('native operation contracts', () => {
  it('preserves the form subtype and uniquely identifies answers', () => {
    const prompt = {
      kind: 'inline-form' as const,
      title: 'Fixture',
      body: 'Choose',
      fields: [
        {
          id: 'choice',
          label: 'Colour',
          customAnswer: true,
          multiple: false,
          choices: [{ id: 'blue', title: 'Blue' }]
        }
      ]
    };
    const encoded = encodeNativePrompt(prompt);
    expect(encoded.variant).toBe('form_message');
    const flow = JSON.parse(JSON.stringify(encoded.content)).nativeFlowMessage;
    expect(flow.buttons).toEqual([{ name: 'form_message', buttonParamsJSON: '' }]);
    expect(JSON.parse(flow.messageParamsJSON).payload.data.components[1].allow_custom_answer).toBe(true);
    expect(
      nativePromptSchema.safeParse({ ...prompt, fields: [...prompt.fields, ...prompt.fields] }).success
    ).toBe(false);
  });
  it('treats only failures that prove nothing reached WhatsApp as unsent', () => {
    for (const error of [
      new PrivateMessageHeldError({ retryAt: new Date(), reason: 'spacing', audience: 'contact' }),
      new TransportDeliveryError('refused', 'not_sent', 'http_client_rejected'),
      new TransportProviderUnavailableError('whatsmeow', 'not paired'),
      new TransportRateLimitError({ providerId: 'whatsmeow', method: 'sendNativePrompt', source: 'local_cooldown', outcome: 'not_attempted' }),
      new TransportCapabilityError('sendNativePrompt', ['whatsmeow'])
    ]) expect(nativeDispatchSentNothing(error)).toBe(true);
    for (const error of [
      new TransportDeliveryError('lost', 'unknown', 'delivery_unknown'),
      new TransportRateLimitError({ providerId: 'whatsmeow', method: 'sendNativePrompt', source: 'provider', outcome: 'unknown' }),
      new Error('connection lost'),
      undefined
    ]) expect(nativeDispatchSentNothing(error)).toBe(false);
  });
  it('keeps Cloud, Web and socket controls independently scoped', () => {
    expect(() => requireNativeOperation('message', 'list')).not.toThrow();
    expect(() => requireNativeOperation('message', 'inline-form')).not.toThrow();
    expect(() => requireNativeOperation('message', 'published-form')).toThrow();
    expect(() => requireNativeOperation('cloud', 'list')).toThrow();
    expect(nativeCapabilityCatalog('pt').find((c) => c.id === 'event.cancel')?.dangerous).toBe(
      true
    );
    expect(
      nativeWebMessageSchema.safeParse({ kind: 'event.rsvp', messageId: 'other', response: 'going' }).success
    ).toBe(false);
  });
});

const dbUrl = process.env.WABP_NATIVE_TEST_DATABASE_URL;
describe.skipIf(!dbUrl)('disposable PostgreSQL operation receipts', () => {
  it('claims once across concurrent requests, retains certain outcomes and blocks ambiguous retries', async () => {
    const client = new PrismaClient({ datasourceUrl: dbUrl! });
    const binding = randomUUID(),
      id = randomUUID(),
      sig = { kind: 'test' };
    let resolve!: () => void;
    const entered = new Promise<void>((r) => (resolve = r));
    let finish!: () => void;
    const wait = new Promise<void>((r) => (finish = r));
    const send = vi.fn(async () => {
      resolve();
      await wait;
      return { postId: 'fixture' };
    });
    try {
      const first = executeNativeOnce(client, binding, id, sig, send, (r) => r as { postId: string });
      await entered;
      expect(await executeNativeOnce(client, binding, id, sig, send)).toMatchObject({
        state: 'reconciliation_required'
      });
      finish();
      await first;
      expect(await executeNativeOnce(client, binding, id, sig, send)).toMatchObject({
        replay: true,
        result: { postId: 'fixture' }
      });
      await expect(executeNativeOnce(client, binding, id, { kind: 'other' }, send)).rejects.toMatchObject({
        statusCode: 409
      });
      expect(send).toHaveBeenCalledTimes(1);
      const failed = randomUUID();
      await expect(
        executeNativeOnce(client, binding, failed, sig, async () => {
          throw new Error('connection lost');
        })
      ).rejects.toThrow('connection lost');
      expect(await executeNativeOnce(client, binding, failed, sig, send)).toMatchObject({
        state: 'reconciliation_required'
      });
      // A send that provably did not leave stays the same intent and goes out later, exactly once.
      const held = randomUUID();
      await expect(
        executeNativeOnce(client, binding, held, sig, async () => {
          throw new PrivateMessageHeldError({ retryAt: new Date(), reason: 'spacing', audience: 'contact' });
        })
      ).rejects.toThrow(/held/);
      expect(await executeNativeOnce(client, binding, held, sig, async () => ({ postId: 'later' }))).toMatchObject({
        result: { postId: 'later' }
      });
      expect(await client.jobRecord.findUniqueOrThrow({ where: { id: (await executeNativeOnce(client, binding, held, sig, send) as { operationId: string }).operationId } }))
        .toMatchObject({ status: 'COMPLETED', attempts: 2 });
    } finally {
      finish();
      await client.$disconnect();
    }
  });
  it('binds a signed submission to the allowed account and recipient, and reads it after reopening', async () => {
    const client = new PrismaClient({ datasourceUrl: dbUrl! });
    const folder = await mkdtemp(join(tmpdir(), 'wabp-cloud-contract-'));
    const file = join(folder, 'binding.json'),
      bind = randomUUID(),
      requestId = randomUUID();
    const b: CloudFlowBinding = {
      runtimeBindingId: bind,
      phoneNumberId: '1234',
      wabaId: '5678',
      graphVersion: 'v24.0',
      accessToken: 'test',
      appSecret: 'test-app',
      verifyToken: 'test-verify',
      recipients: ['10000000001']
    };
    await writeFile(file, JSON.stringify([b]), { mode: 0o600 });
    vi.stubEnv('WABP_CLOUD_FLOWS_BINDINGS_FILE', file);
    const accountId = randomUUID();
    const policyId = randomUUID();
    const store = new MemoryPrivateMessageSafetyStore();
    const audit = vi.fn(async (_event: unknown) => {});
    const server = () => {
      const s = Fastify();
      registerCloudFlowRoutes(s, { fullAccess: (r) => r.headers.authorization === 'fixture', account:async()=>({appType:'business',phone:'10000000999',verifiedAt:new Date()}), auditFor:()=>audit }, client, () => store);
      return s;
    };
    let app = server();
    const path = '/api/v1/whatsapp-accounts/' + bind + '/cloud-flows',
      hook = '/webhooks/whatsapp/flows/' + bind;
    const auth = { authorization: 'fixture' };
    let sends = 0;
    vi.stubGlobal('fetch', async (u: string, opts: RequestInit) => {
      if (u.includes('/phone_numbers?')) return Response.json({data:[{id:b.phoneNumberId,display_phone_number:'+10000000999'}]});
      if (u.includes('service_pricing_policy')) return Response.json({id:b.wabaId,service_pricing_policy:'PAID_EXEMPT'});
      if (opts.method === 'GET') return Response.json({ whatsapp_business_account: { id: b.wabaId } });
      sends++;
      return Response.json({ messages: [{ id: 'fixture-parent' }] });
    });
    const payload = {
      requestId,
      action: {
        kind: 'send',
        flowId: '123',
        recipient: b.recipients[0],
        mode: 'draft',
        screen: 'START',
        body: 'Choose',
        label: 'Open'
      }
    };
    const post = (body: unknown, signature?: string) => {
      const wire = JSON.stringify(body);
      return app.inject({
        method: 'POST',
        url: hook,
        payload: wire,
        headers: {
          'content-type': 'application/json',
          'x-hub-signature-256':
            signature ?? 'sha256=' + createHmac('sha256', b.appSecret).update(wire).digest('hex')
        }
      });
    };
    const reply = (from: string, parent: string) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: b.wabaId,
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: b.phoneNumberId },
                messages: [
                  {
                    type: 'interactive',
                    from,
                    id: 'completion',
                    context: { id: parent },
                    interactive: {
                      type: 'nfm_reply',
                      nfm_reply: {
                        response_json: JSON.stringify({ flow_token: flowToken(b, requestId), colour: 'blue' })
                      }
                    }
                  }
                ]
              }
            }
          ]
        }
      ]
    });
    try {
      await client.whatsAppAccount.create({ data: { id: accountId } });
      await client.whatsAppSession.create({ data: { id: bind, whatsAppAccountId: accountId, localAuthPath: 'fixture' } });
      await client.runtimeBinding.create({ data: { id: bind, whatsAppAccountId: accountId, whatsAppSessionId: bind } });
      const inbound={object:'whatsapp_business_account',entry:[{id:b.wabaId,changes:[{field:'messages',value:{
        metadata:{phone_number_id:b.phoneNumberId},messages:[{type:'text',from:b.recipients[0],timestamp:String(Math.floor(Date.now()/1000))}]
      }}]}]};
      expect((await post(inbound)).statusCode).toBe(200);
      const limit = await client.runtimeSetting.create({
        // Transport safety is configured once for the platform.
        data: { id: policyId, whatsAppAccountId: null, key: PRIVATE_MESSAGE_SAFETY_SETTING_KEY, valueJson: { privateIntervalMs: 3_600_000, privateBurst: 1 } }
      });
      // One private message a minute ago used the account's only one per hour.
      const linked = new PrivateMessageSafety({
        accountId, store, policy: () => ({ ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY, privateIntervalMs: 3_600_000, privateBurst: 1 }),
        isKnownContact: async () => true, now: () => Date.now() - 60_000
      });
      await linked.admit('10000000002@c.us');
      expect((await app.inject({ method: 'POST', url: path, payload })).statusCode).toBe(403);
      const send = () => app.inject({ method: 'POST', url: path, headers: auth, payload });
      const held = await send();
      expect(held.statusCode).toBe(429);
      expect(Number(held.headers['retry-after'])).toBeGreaterThan(0);
      expect(sends).toBe(0);
      expect(audit).not.toHaveBeenCalled();
      await client.runtimeSetting.update({ where: { id: limit.id }, data: { valueJson: { privateIntervalMs: 30_000, privateBurst: 1 } } });
      const attempts = await Promise.all([send(), send()]);
      expect(attempts.map(r => r.statusCode)).toEqual([200, 200]);
      expect((await send()).json().replay).toBe(true);
      // One more admitted: a second would have had to wait 30 s and been held.
      expect(store.snapshot(accountId)?.privateBucket?.tokens).toBeCloseTo(0);
      expect(sends).toBe(1);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit.mock.calls[0]?.[0]).toEqual({ runtimeBindingId: bind, requestId, operation: 'send' });
      expect((await post(reply(b.recipients[0]!, 'fixture-parent'), 'invalid')).statusCode).toBe(403);
      await post(reply('10000000002', 'fixture-parent'));
      await post(reply(b.recipients[0]!, 'wrong'));
      await post(reply(b.recipients[0]!, ''));
      const result = () =>
        app.inject({ method: 'GET', url: path + '/submissions/' + requestId, headers: auth });
      expect((await result()).statusCode).toBe(404);
      expect((await post(reply(b.recipients[0]!, 'fixture-parent'))).statusCode).toBe(200);
      const saved = (await result()).json();
      expect(saved.answers).toEqual({ colour: 'blue' });
      await app.close();
      app = server();
      await post(reply(b.recipients[0]!, 'fixture-parent'));
      expect((await result()).json()).toEqual(saved);
    } finally {
      await app.close();
      await client.runtimeSetting.deleteMany({ where: { id: policyId } });
      await client.whatsAppAccount.deleteMany({ where: { id: accountId } });
      await client.$disconnect();
      await rm(folder, { recursive: true, force: true });
    }
  });
});
