import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  registerCloudBindingRoutes,
  recordCloudCallback,
  requireBusiness,
  type CloudAccess
} from './cloudBindingRoutes';
import { saveCloudWindows, requireFreeCloudDelivery } from '../transport/cloudFreeDelivery';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { RuntimeConfigService } from '../config/configModel';
import { loadConfig } from '../config/runtimeConfig';
import {
  archivedPrivateContactLookup,
  createRedisPrivateMessageSafetyStore,
  isPrivateMessageHeldError,
  PrivateMessageSafety,
  type PrivateMessageSafetyStore
} from '../transport/privateMessageSafety';
import {
  callCloudFlow,
  cloudCompletions,
  cloudFlowAction,
  cloudFlowBinding,
  flowRecordId,
  flowToken,
  matchesVerifyToken,
  validSignature,
  verifyCloudPhone
} from '../transport/cloudFlows';
import { requireNativeOperation } from '../whatsappControls/nativeCapabilityCatalog';
import { executeNativeOnce } from './nativeOperationReceipt';

export const cloudFlowWebhookPath = '/webhooks/whatsapp/flows/:runtimeBindingId';
const params = z.object({ runtimeBindingId: z.string().min(1).max(128) });
const requestBody = z.object({ requestId: z.string().uuid(), action: cloudFlowAction }).strict();
const storedOrigin = z.object({
  requestId: z.string(),
  recipient: z.string(),
  messageId: z.string().optional()
});

export function registerCloudFlowRoutes(
  server: FastifyInstance,
  access: CloudAccess,
  db: PrismaClient = prisma,
  createMessageStore: () => PrivateMessageSafetyStore = () =>
    createRedisPrivateMessageSafetyStore(loadConfig().REDIS_URL)
) {
  registerCloudBindingRoutes(server, access, db);
  let messageStore: PrivateMessageSafetyStore | undefined;
  server.addHook('onClose', async () => {
    await messageStore?.close();
  });
  const base = '/api/v1/whatsapp-accounts/:runtimeBindingId/cloud-flows';
  server.post(base, { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    if (!access.fullAccess(req)) return reply.code(403).send();
    reply.header('cache-control', 'no-store');
    const { runtimeBindingId } = params.parse(req.params);
    const { requestId, action } = requestBody.parse(req.body);
    const b = await cloudFlowBinding(runtimeBindingId, db);
    requireNativeOperation(runtimeBindingId, 'cloud', action.kind, { cloudConfigured: true });
    await requireBusiness(access, runtimeBindingId, false);
    const token = flowToken(b, requestId);
    if ('recipient' in action && !b.recipients.includes(action.recipient))
      return reply.code(403).send({ message: 'Recipient is outside the configured Cloud audience.' });
    const inspectOwnedFlow = async (flowId: string) => {
      const info = await callCloudFlow(b, { kind: 'inspect', flowId }, token);
      if ((info.whatsapp_business_account as { id?: string } | undefined)?.id !== b.wabaId)
        throw Object.assign(new Error('The Flow does not belong to this Business account.'), {
          statusCode: 403
        });
      return info;
    };
    if (action.kind === 'inspect') return inspectOwnedFlow(action.flowId);
    if (action.kind === 'list') return callCloudFlow(b, action, token);

    let freeUntil = 0;
    const beforeDispatch = async () => {
      if ('flowId' in action) await inspectOwnedFlow(action.flowId);
      if (!('recipient' in action)) return;
      const verified = await requireBusiness(access, runtimeBindingId, true);
      await verifyCloudPhone(b, verified.phone);
      freeUntil = await requireFreeCloudDelivery(db, b, action);
      const { whatsAppAccountId } = await db.runtimeBinding.findUniqueOrThrow({
        where: { id: runtimeBindingId },
        select: { whatsAppAccountId: true }
      });
      const pending = await db.outboxMessage.findFirst({
        where: {
          runtimeBindingId,
          status: { in: ['PENDING', 'RETRYING'] },
          OR: [
            { chatId: { endsWith: '@c.us' } },
            { chatId: { endsWith: '@lid' } },
            { chatId: { endsWith: '@s.whatsapp.net' } }
          ]
        },
        select: { id: true }
      });
      if (pending)
        throw Object.assign(
          new Error('This account has private messages queued. Retry after they are delivered.'),
          { statusCode: 409 }
        );
      const config = new RuntimeConfigService(db, whatsAppAccountId, runtimeBindingId);
      const safety = new PrivateMessageSafety({
        accountId: whatsAppAccountId,
        store: (messageStore ??= createMessageStore()),
        policy: () => config.privateMessageSafetyPolicy(),
        isKnownContact: archivedPrivateContactLookup(db, runtimeBindingId)
      });
      try {
        await safety.admit(`${action.recipient}@c.us`);
      } catch (error) {
        if (isPrivateMessageHeldError(error)) {
          reply.header('retry-after', Math.max(1, Math.ceil((error.retryAt.getTime() - Date.now()) / 1000)));
          throw Object.assign(error, { statusCode: 429 });
        }
        throw error;
      }
    };
    const perform = async () => {
      await access.auditFor(req)({ runtimeBindingId, requestId, operation: action.kind });
      if ('recipient' in action) {
        const origin = { requestId, recipient: action.recipient };
        const id = flowRecordId('origin', runtimeBindingId, token);
        await db.jobRecord.create({
          data: { id, type: 'whatsapp.cloud.flow.origin.v1', status: 'RUNNING', payloadJson: origin }
        });
        if (Date.now() >= freeUntil)
          throw Object.assign(new Error('The confirmed free delivery window expired before dispatch.'), {
            statusCode: 409
          });
        const sent = await callCloudFlow(b, action, token);
        const messageId = z
          .object({ messages: z.array(z.object({ id: z.string().min(1) })).min(1) })
          .parse(sent).messages[0]!.id;
        await db.jobRecord.update({
          where: { id },
          data: { status: 'COMPLETED', payloadJson: { ...origin, messageId } }
        });
        return { messageId };
      }
      return callCloudFlow(b, action, token);
    };
    return executeNativeOnce(
      db,
      runtimeBindingId,
      requestId,
      { cloudFlow: action },
      perform,
      (r) => JSON.parse(JSON.stringify(r)) as Prisma.InputJsonValue,
      beforeDispatch
    );
  });
  server.get(base + '/submissions/:requestId', async (req, reply) => {
    if (!access.fullAccess(req)) return reply.code(403).send();
    reply.header('cache-control', 'no-store');
    const { runtimeBindingId, requestId } = params.extend({ requestId: z.string().uuid() }).parse(req.params);
    const found = await db.jobRecord.findUnique({
      where: { id: flowRecordId('reply', runtimeBindingId, requestId) }
    });
    if (!found) return reply.code(404).send();
    return found.payloadJson;
  });
  server.register(async (webhook) => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 1024 * 1024 },
      (_r, b, done) => done(null, b)
    );
    webhook.get(cloudFlowWebhookPath, async (req, reply) => {
      const b = await cloudFlowBinding(params.parse(req.params).runtimeBindingId, db);
      const q = z
        .object({
          'hub.mode': z.literal('subscribe'),
          'hub.verify_token': z.string(),
          'hub.challenge': z.string().max(512)
        })
        .parse(req.query);
      if (!matchesVerifyToken(q['hub.verify_token'], b.verifyToken)) return reply.code(403).send();
      await recordCloudCallback(db, b, 'challenge');
      return reply.header('cache-control', 'no-store').type('text/plain').send(q['hub.challenge']);
    });
    webhook.post(cloudFlowWebhookPath, async (req, reply) => {
      const b = await cloudFlowBinding(params.parse(req.params).runtimeBindingId, db);
      if (
        !Buffer.isBuffer(req.body) ||
        !validSignature(b.appSecret, req.body, req.headers['x-hub-signature-256'])
      )
        return reply.code(403).send();
      const scoped = z
        .object({
          object: z.literal('whatsapp_business_account'),
          entry: z.array(
            z.object({
              id: z.string(),
              changes: z.array(z.object({ field: z.string(), value: z.unknown() }))
            })
          )
        })
        .safeParse(JSON.parse(req.body.toString('utf8')));
      if (
        scoped.success &&
        scoped.data.entry.some(
          (entry) =>
            entry.id === b.wabaId &&
            entry.changes.some(
              (change) =>
                change.field === 'messages' &&
                z
                  .object({ metadata: z.object({ phone_number_id: z.literal(b.phoneNumberId) }) })
                  .safeParse(change.value).success
            )
        )
      ) {
        await recordCloudCallback(db, b, 'event');
        await saveCloudWindows(db, b, req.body);
      }
      for (const completion of cloudCompletions(req.body, b)) {
        const record = await db.jobRecord.findUnique({
          where: { id: flowRecordId('origin', b.runtimeBindingId, completion.token) }
        });
        const origin = storedOrigin.safeParse(record?.payloadJson);
        if (!origin.success || origin.data.recipient !== completion.from) continue;
        if (!origin.data.messageId) return reply.header('retry-after', '3').code(503).send();
        if (origin.data.messageId !== completion.parentId) continue;
        await db.jobRecord.createMany({
          skipDuplicates: true,
          data: [
            {
              id: flowRecordId('reply', b.runtimeBindingId, origin.data.requestId),
              type: 'whatsapp.cloud.flow.reply.v1',
              status: 'COMPLETED',
              payloadJson: {
                messageId: completion.messageId,
                parentId: origin.data.messageId,
                answers: completion.answers as Prisma.InputJsonObject,
                receivedAt: new Date().toISOString()
              }
            }
          ]
        });
      }
      return reply.code(200).send({ received: true });
    });
  });
}
