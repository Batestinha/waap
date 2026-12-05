import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import {
  callCloudFlow,
  cloudCompletions,
  cloudFlowAction,
  cloudFlowBinding,
  flowRecordId,
  flowToken,
  matchesVerifyToken,
  validSignature
} from '../transport/cloudFlows';
import { createNativeRequestPacer } from '../transport/nativeRequestPacer';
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
  access: {
    fullAccess: (r: FastifyRequest) => boolean;
    audit: (
      r: FastifyRequest,
      event: { runtimeBindingId: string; requestId: string; operation: string }
    ) => Promise<void>;
  },
  db: Pick<PrismaClient, 'jobRecord'> = prisma
) {
  let pacer: ReturnType<typeof createNativeRequestPacer> | undefined;
  const acquire = () => {
    if (!process.env.REDIS_URL) throw new Error('The shared native request clock is unavailable.');
    pacer ??= createNativeRequestPacer(process.env.REDIS_URL);
    return pacer.acquire();
  };
  server.addHook('onClose', async () => {
    pacer?.close();
  });
  const base = '/api/v1/whatsapp-accounts/:runtimeBindingId/cloud-flows';
  server.post(base, { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    if (!access.fullAccess(req)) return reply.code(403).send();
    reply.header('cache-control', 'no-store');
    const { runtimeBindingId } = params.parse(req.params);
    const { requestId, action } = requestBody.parse(req.body);
    requireNativeOperation(runtimeBindingId, 'cloud', action.kind);
    const b = await cloudFlowBinding(runtimeBindingId);
    const token = flowToken(b, requestId);
    if ('recipient' in action && !b.recipients.includes(action.recipient))
      return reply.code(403).send({ message: 'Recipient is outside the configured Cloud audience.' });
    const perform = async () => {
      if (action.kind !== 'list' && action.kind !== 'inspect')
        await access.audit(req, { runtimeBindingId, requestId, operation: action.kind });
      if ('flowId' in action) {
        const info = await callCloudFlow(b, { kind: 'inspect', flowId: action.flowId }, token, acquire);
        if ((info.whatsapp_business_account as { id?: string } | undefined)?.id !== b.wabaId)
          throw Object.assign(new Error('The Flow does not belong to this Business account.'), {
            statusCode: 403
          });
        if (action.kind === 'inspect') return info;
      }
      if ('recipient' in action) {
        const origin = { requestId, recipient: action.recipient };
        const id = flowRecordId('origin', runtimeBindingId, token);
        await db.jobRecord.create({
          data: { id, type: 'whatsapp.cloud.flow.origin.v1', status: 'RUNNING', payloadJson: origin }
        });
        const sent = await callCloudFlow(b, action, token, acquire);
        const messageId = z
          .object({ messages: z.array(z.object({ id: z.string().min(1) })).min(1) })
          .parse(sent).messages[0]!.id;
        await db.jobRecord.update({
          where: { id },
          data: { status: 'COMPLETED', payloadJson: { ...origin, messageId } }
        });
        return { messageId };
      }
      return callCloudFlow(b, action, token, acquire);
    };
    if (action.kind === 'inspect' || action.kind === 'list') return perform();
    return executeNativeOnce(
      db,
      runtimeBindingId,
      requestId,
      { cloudFlow: action },
      perform,
      (r) => JSON.parse(JSON.stringify(r)) as Prisma.InputJsonValue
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
      const b = await cloudFlowBinding(params.parse(req.params).runtimeBindingId);
      const q = z
        .object({
          'hub.mode': z.literal('subscribe'),
          'hub.verify_token': z.string(),
          'hub.challenge': z.string().max(512)
        })
        .parse(req.query);
      if (!matchesVerifyToken(q['hub.verify_token'], b.verifyToken)) return reply.code(403).send();
      return reply.type('text/plain').send(q['hub.challenge']);
    });
    webhook.post(cloudFlowWebhookPath, async (req, reply) => {
      const b = await cloudFlowBinding(params.parse(req.params).runtimeBindingId);
      if (
        !Buffer.isBuffer(req.body) ||
        !validSignature(b.appSecret, req.body, req.headers['x-hub-signature-256'])
      )
        return reply.code(403).send();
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
