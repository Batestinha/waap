import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { randomUUID, createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCloudFlowRoutes } from '../src/platform/operatorConsole/cloudFlowRoutes';
import { requireFreeCloudDelivery, signedCloudWindows } from '../src/platform/transport/cloudFreeDelivery';
import { verifyCloudPhone, type CloudFlowBinding } from '../src/platform/transport/cloudFlows';

const b: CloudFlowBinding = {
  runtimeBindingId: 'fixture',
  phoneNumberId: '1234',
  wabaId: '5678',
  accessToken: 'fixture-token',
  appSecret: 'fixture-secret',
  verifyToken: 'fixture-verify',
  recipients: ['10000000001'],
  graphVersion: 'v27.0'
};
const flow = {
  kind: 'send' as const,
  mode: 'draft' as const,
  flowId: '123',
  screen: 'START',
  body: 'Choose',
  label: 'Open',
  recipient: b.recipients[0]!
};
const event = (value: object, id = b.wabaId) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      id,
      changes: [{ field: 'messages', value: { metadata: { phone_number_id: b.phoneNumberId }, ...value } }]
    }
  ]
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe('Cloud phone ownership and free delivery', () => {
  it('only follows opaque paging cursors on the configured Graph origin and verifies the exact number', async () => {
    const graph = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          data: [],
          paging: { next: 'https://example.invalid/', cursors: { after: 'page&2' } }
        })
      )
      .mockResolvedValueOnce(
        Response.json({ data: [{ id: b.phoneNumberId, display_phone_number: '+1 234 567' }] })
      );
    vi.stubGlobal('fetch', graph);
    await verifyCloudPhone(b, '1234567');
    expect(graph.mock.calls[1]![0]).toContain('/' + b.wabaId + '/phone_numbers?');
    expect(graph.mock.calls[1]![0]).toContain('after=page%262');
    graph.mockResolvedValueOnce(
      Response.json({ data: [{ id: b.phoneNumberId, display_phone_number: '+1 234 568' }] })
    );
    await expect(verifyCloudPhone(b, '1234567')).rejects.toThrow('this WhatsApp number');
  });
  it('rejects uncertain monthly allowance, expired or unscoped windows and fee-bearing templates', async () => {
    const now = Date.now();
    const t = Math.floor(now / 1000);
    const payload = {
      messages: [{ from: flow.recipient, timestamp: String(t), type: 'text' }],
      statuses: [
        {
          status: 'sent',
          timestamp: String(t),
          recipient_id: flow.recipient,
          conversation: { origin: { type: 'referral_conversion' }, expiration_timestamp: String(t + 7200) }
        }
      ]
    };
    expect(signedCloudWindows(Buffer.from(JSON.stringify(event(payload, '999'))), b, now).size).toBe(0);
    expect(
      signedCloudWindows(Buffer.from(JSON.stringify(event(payload))), b, now).get(flow.recipient)?.freeUntil
    ).toBe((t + 7200) * 1000);
    const windows = vi.fn().mockResolvedValue({ freeUntil: null, serviceUntil: new Date(now + 7200000) });
    const db = { whatsAppCloudWindow: { findUnique: windows } } as unknown as PrismaClient;
    const graph = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: b.wabaId, service_pricing_policy: 'REGULAR' }));
    vi.stubGlobal('fetch', graph);
    await expect(requireFreeCloudDelivery(db, b, flow)).rejects.toThrow('free delivery');
    await expect(
      requireFreeCloudDelivery(db, b, {
        kind: 'template.send',
        name: 'test',
        language: 'en',
        recipient: flow.recipient
      })
    ).rejects.toThrow();
    windows.mockResolvedValueOnce({
      freeUntil: new Date(now + 7200000),
      serviceUntil: new Date(now + 7200000)
    });
    await requireFreeCloudDelivery(db, b, flow);
    windows.mockResolvedValueOnce({ freeUntil: null, serviceUntil: new Date(now - 1) });
    await expect(requireFreeCloudDelivery(db, b, flow)).rejects.toThrow('service window');
    expect(graph).toHaveBeenCalledTimes(1);
  });
});
const url = process.env.WABP_NATIVE_TEST_DATABASE_URL;
describe.skipIf(!url)('guided Meta Cloud connection', () => {
  it('gates Business accounts, verifies and rotates encrypted credentials and records separate callback states', async () => {
    if (!url) throw new Error('Missing test database URL');
    const db = new PrismaClient({ datasourceUrl: url });
    const bind = randomUUID(),
      accountId = randomUUID();
    let appType = 'personal';
    const app = Fastify();
    const audit = vi.fn(async () => {});
    vi.stubEnv('WABP_CLOUD_FLOWS_BINDINGS_FILE', '');
    registerCloudFlowRoutes(
      app,
      {
        account: async () => ({ appType, phone: '123456789', verifiedAt: new Date() }),
        auditFor: () => audit,
        fullAccess: (r) => r.headers.authorization === 'operator'
      },
      db
    );
    const graph = vi.fn(async () =>
      Response.json({ data: [{ id: b.phoneNumberId, display_phone_number: '+123456789' }] })
    );
    vi.stubGlobal('fetch', graph);
    const path = '/api/v1/whatsapp-accounts/' + bind + '/cloud-binding',
      hook = '/webhooks/whatsapp/flows/' + bind;
    const headers = { authorization: 'operator' };
    const { runtimeBindingId: _binding, verifyToken: _token, ...input } = b;
    const put = (revision: number, token = input.accessToken) =>
      app.inject({ method: 'PUT', url: path, headers, payload: { ...input, accessToken: token, revision } });
    const state = async () => (await app.inject({ url: path, headers })).json();
    try {
      await db.whatsAppAccount.create({ data: { id: accountId } });
      await db.whatsAppSession.create({
        data: { id: bind, whatsAppAccountId: accountId, localAuthPath: 'fixture' }
      });
      await db.runtimeBinding.create({
        data: { id: bind, whatsAppAccountId: accountId, whatsAppSessionId: bind }
      });
      expect((await app.inject({ url: path })).statusCode).toBe(403);
      expect((await put(0)).statusCode).toBe(409);
      expect(graph).not.toHaveBeenCalled();
      appType = 'business';
      const connected = await put(0);
      expect(connected.statusCode).toBe(200);
      const token = connected.json().webhookVerifyToken;
      expect(token).toHaveLength(43);
      let view = await state();
      expect(view).toMatchObject({
        source: 'console',
        revision: 1,
        webhookVerifiedAt: null,
        signedEventAt: null
      });
      expect(JSON.stringify(view)).not.toContain(token);
      const saved = await db.whatsAppCloudBinding.findUniqueOrThrow({ where: { runtimeBindingId: bind } });
      expect(saved.encryptedBinding).toMatch(/^local:v1:/);
      expect(saved.encryptedBinding).not.toContain(b.appSecret);
      const challenge = await app.inject({
        url: hook,
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': 'receipt' }
      });
      expect(challenge.payload).toBe('receipt');
      const raw = JSON.stringify(event({ messages: [] }));
      const signature = 'sha256=' + createHmac('sha256', b.appSecret).update(raw).digest('hex');
      expect(
        (
          await app.inject({
            url: hook,
            method: 'POST',
            payload: raw,
            headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }
          })
        ).statusCode
      ).toBe(200);
      view = await state();
      expect(view.webhookVerifiedAt).toBeTruthy();
      expect(view.signedEventAt).toBeTruthy();
      expect((await put(0)).statusCode).toBe(409);
      expect((await put(1, 'replacement-token')).json()).toEqual({ connected: true });
      expect(JSON.stringify(audit.mock.calls)).not.toContain('replacement-token');
      expect(
        (await app.inject({ method: 'DELETE', url: path, headers, payload: { revision: 2 } })).statusCode
      ).toBe(200);
      expect((await state()).source).toBe('none');
    } finally {
      await app.close();
      await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
      await db.$disconnect();
    }
  });
});
