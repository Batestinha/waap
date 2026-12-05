import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import {
  bindingSchema,
  cloudFlowBinding,
  configuredCloudFile,
  verifyCloudPhone,
  type CloudFlowBinding
} from '../transport/cloudFlows';
import { loadConfig } from '../config/runtimeConfig';
import { SecretStore } from '../security/secretStore';

export interface CloudAccess {
  fullAccess: (r: FastifyRequest) => boolean;
  account: (
    id: string,
    refresh: boolean
  ) => Promise<{ appType: string; phone: string; verifiedAt: Date | null }>;
  auditFor: (
    r: FastifyRequest
  ) => (event: { runtimeBindingId: string; requestId: string; operation: string }) => Promise<void>;
}
export const callbackReceiptId = (b: CloudFlowBinding, kind: 'challenge' | 'event' | 'credentials') =>
  'cloud-callback-' +
  createHash('sha256')
    .update(
      JSON.stringify([
        b.runtimeBindingId,
        b.wabaId,
        b.phoneNumberId,
        kind === 'credentials' ? b.accessToken : b.verifyToken,
        kind
      ])
    )
    .digest('hex');
export async function recordCloudCallback(
  db: PrismaClient,
  b: CloudFlowBinding,
  kind: 'challenge' | 'event'
) {
  const field = kind === 'challenge' ? 'webhookVerifiedAt' : 'signedEventAt';
  const saved = await db.whatsAppCloudBinding.findUnique({ where: { runtimeBindingId: b.runtimeBindingId } });
  if (saved) {
    // A callback already in flight must not verify a newer credential revision.
    const current = bindingSchema.parse(
      JSON.parse(new SecretStore(loadConfig()).decryptSecret(saved.encryptedBinding))
    );
    if (
      current.verifyToken !== b.verifyToken ||
      current.appSecret !== b.appSecret ||
      current.phoneNumberId !== b.phoneNumberId ||
      current.wabaId !== b.wabaId
    )
      return;
    await db.whatsAppCloudBinding.updateMany({
      where: { runtimeBindingId: b.runtimeBindingId, revision: saved.revision },
      data: { [field]: new Date() }
    });
  } else {
    const id = callbackReceiptId(b, kind);
    await db.jobRecord.upsert({
      where: { id },
      create: { id, type: 'whatsapp.cloud.callback.v1', status: 'COMPLETED', payloadJson: {} },
      update: { status: 'COMPLETED' }
    });
  }
}
const fields = bindingSchema
  .omit({ runtimeBindingId: true, verifyToken: true })
  .extend({
    recipients: z
      .array(z.string().regex(/^[0-9]{6,15}$/))
      .min(1)
      .max(200),
    revision: z.number().int().min(0),
    rotateWebhook: z.boolean().default(false)
  })
  .strict();
const idParam = z.object({ runtimeBindingId: z.string().min(1).max(128) });
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
export async function requireBusiness(access: CloudAccess, id: string, refresh = true) {
  const account = await access.account(id, refresh);
  if (account.appType !== 'business' || !account.phone)
    throw fail(409, 'Verify a linked WhatsApp Business account to connect Meta Cloud.');
  return account;
}
export function registerCloudBindingRoutes(server: FastifyInstance, access: CloudAccess, db: PrismaClient) {
  const base = '/api/v1/whatsapp-accounts/:runtimeBindingId/cloud-binding';
  const operator = (req: FastifyRequest) => {
    if (!access.fullAccess(req)) throw fail(403, 'Account operator access is required.');
    return idParam.parse(req.params).runtimeBindingId;
  };
  const audit = (req: FastifyRequest, id: string, operation: string) =>
    access.auditFor(req)({ runtimeBindingId: id, requestId: randomUUID(), operation });
  const lookupFile = async (id: string) =>
    (await configuredCloudFile()).find((b) => b.runtimeBindingId === id);
  server.get(base, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = operator(req);
    const account = await access.account(id, false);
    const file = await lookupFile(id);
    const row = await db.whatsAppCloudBinding.findUnique({ where: { runtimeBindingId: id } });
    const b = file || row ? await cloudFlowBinding(id, db) : undefined;
    const challenge = file
      ? await db.jobRecord.findUnique({
          where: { id: callbackReceiptId(file, 'challenge') },
          select: { updatedAt: true }
        })
      : null;
    const event = file
      ? await db.jobRecord.findUnique({
          where: { id: callbackReceiptId(file, 'event') },
          select: { updatedAt: true }
        })
      : null;
    return {
      account,
      source: file ? 'server' : row ? 'console' : 'none',
      revision: row?.revision ?? 0,
      ...(b
        ? {
            wabaId: b.wabaId,
            phoneNumberId: b.phoneNumberId,
            graphVersion: b.graphVersion,
            recipients: b.recipients
          }
        : {}),
      callbackPath: '/webhooks/whatsapp/flows/' + encodeURIComponent(id),
      credentialsCheckedAt:
        row?.credentialsCheckedAt ??
        (file
          ? (
              await db.jobRecord.findUnique({
                where: { id: callbackReceiptId(file, 'credentials') },
                select: { updatedAt: true }
              })
            )?.updatedAt
          : null) ??
        null,
      webhookVerifiedAt: row?.webhookVerifiedAt ?? challenge?.updatedAt ?? null,
      signedEventAt: row?.signedEventAt ?? event?.updatedAt ?? null
    };
  });
  server.post(base + '/refresh', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return access.account(operator(req), true);
  });
  server.post(base + '/verify', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = operator(req);
    const account = await requireBusiness(access, id);
    const row = await db.whatsAppCloudBinding.findUnique({
      where: { runtimeBindingId: id },
      select: { revision: true }
    });
    const binding = await cloudFlowBinding(id, db);
    await verifyCloudPhone(binding, account.phone);
    if (row)
      await db.whatsAppCloudBinding.updateMany({
        where: { runtimeBindingId: id, revision: row.revision },
        data: { credentialsCheckedAt: new Date() }
      });
    else {
      const receipt = callbackReceiptId(binding, 'credentials');
      await db.jobRecord.upsert({
        where: { id: receipt },
        create: { id: receipt, type: 'whatsapp.cloud.credentials.v1', status: 'COMPLETED', payloadJson: {} },
        update: { status: 'COMPLETED' }
      });
    }
    await audit(req, id, 'binding.verify');
    return { verified: true };
  });
  server.put(base, { bodyLimit: 32768 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = operator(req);
    const parsed = fields.safeParse(req.body);
    if (!parsed.success)
      throw fail(
        400,
        'Enter the Business Account ID, phone number ID, Graph version, credentials and allowed recipient numbers.'
      );
    const { revision, rotateWebhook, ...input } = parsed.data;
    const account = await requireBusiness(access, id);
    const files = await configuredCloudFile();
    if (files.some((f) => f.runtimeBindingId === id || f.phoneNumberId === input.phoneNumberId))
      throw fail(409, 'This phone is managed by the server configuration.');
    const prior = await db.whatsAppCloudBinding.findUnique({ where: { runtimeBindingId: id } });
    if ((prior?.revision ?? 0) !== revision) throw fail(409, 'The connection changed. Refresh and retry.');
    if (prior && (input.phoneNumberId !== prior.phoneNumberId || input.wabaId !== prior.wabaId))
      throw fail(409, 'Disconnect the current Cloud phone before changing its identity.');
    const store = new SecretStore(loadConfig());
    const previous = prior
      ? bindingSchema.parse(JSON.parse(store.decryptSecret(prior.encryptedBinding)))
      : undefined;
    const newWebhook = !previous || rotateWebhook;
    const verifyToken = newWebhook ? randomBytes(32).toString('base64url') : previous!.verifyToken;
    const binding = { ...input, verifyToken, runtimeBindingId: id };
    await verifyCloudPhone(binding, account.phone);
    const data = {
      wabaId: binding.wabaId,
      phoneNumberId: binding.phoneNumberId,
      displayPhone: account.phone,
      credentialsCheckedAt: new Date(),
      encryptedBinding: store.encryptSecret(JSON.stringify(binding))
    };
    try {
      if (prior) {
        const updated = await db.whatsAppCloudBinding.updateMany({
          where: { runtimeBindingId: id, revision },
          data: {
            ...data,
            revision: { increment: 1 },
            ...(newWebhook ? { webhookVerifiedAt: null } : {}),
            ...(previous?.appSecret !== binding.appSecret ? { signedEventAt: null } : {})
          }
        });
        if (!updated.count) throw fail(409, 'The connection changed. Refresh and retry.');
      } else await db.whatsAppCloudBinding.create({ data: { ...data, runtimeBindingId: id } });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002')
        throw fail(409, 'This Cloud phone already has a connection.');
      throw error;
    }
    await audit(req, id, prior ? 'binding.rotate' : 'binding.connect');
    return { connected: true, ...(newWebhook ? { webhookVerifyToken: verifyToken } : {}) };
  });
  server.delete(base, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const id = operator(req);
    if (await lookupFile(id)) throw fail(409, 'This connection is managed by the server.');
    const { revision } = z.object({ revision: z.number().int().positive() }).strict().parse(req.body);
    await db.$transaction(async (tx) => {
      const removed = await tx.whatsAppCloudBinding.deleteMany({ where: { runtimeBindingId: id, revision } });
      if (!removed.count) throw fail(409, 'The connection changed. Refresh and retry.');
      await tx.whatsAppCloudWindow.deleteMany({ where: { runtimeBindingId: id } });
    });
    await audit(req, id, 'binding.disconnect');
    return { disconnected: true };
  });
}
