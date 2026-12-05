import type { TranslateFn } from '../i18n/types';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { WorkflowPrincipal, NativeWorkflowOperation } from './contracts';
import { workflowDigest, type WorkflowActionResult } from './contracts';
import type { AvailableWorkflowAction, WorkflowActionCatalogDeps } from './actionCatalog';
import { executeNativeOnce, readNativeOperation } from '../operatorConsole/nativeOperationReceipt';
import { nativeOperationEnabled } from '../whatsappControls/nativeCapabilityCatalog';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import type { ObjectStateUpdate, TransportAdapter } from '../transport/transportTypes';
import type { IdentityAddressService } from '../identity/identityAddressService';

const name = z.string().trim().min(1).max(128);
const timestamp = z.string().datetime({ offset: true });
const schedule = z
  .object({
    eventKey: name,
    title: z.string().trim().min(1).max(1000),
    startsAt: timestamp,
    endsAt: timestamp.optional(),
    description: z.string().max(5000).optional(),
    location: z.string().max(1000).optional()
  })
  .strict()
  .refine((v) => !v.endsAt || Date.parse(v.endsAt) > Date.parse(v.startsAt));
const schemas = {
  'event.create': schedule,
  'event.edit': schedule,
  'event.cancel': z.object({ eventKey: name }).strict(),
  'channel.post': z.object({ text: z.string().trim().min(1).max(4096) }).strict(),
  'subgroup.create': z.object({ title: z.string().trim().min(1).max(100), hidden: z.boolean() }).strict(),
  'subgroup.link': z.object({ childGroupId: name, hidden: z.boolean() }).strict()
};
type Principal = WorkflowPrincipal;
interface Deps {
  db: PrismaClient;
  transport: TransportAdapter;
  identities: IdentityAddressService;
  translatorFor(identityId: string, scopeId: string): Promise<TranslateFn>;
  configFor(pluginId: string, scopeId: string): Promise<unknown>;
}
function receiptKey(p: Principal, owner: string, operationId: string) {
  return (
    'flow-action:' + workflowDigest([p.runtimeBindingId, p.actorIdentityId, p.scopeId, owner, operationId])
  );
}
export class NativeWorkflowActions {
  constructor(private readonly deps: Deps) {}

  private async group(p: Principal, id?: string) {
    const groupId = id ?? p.groupId;
    if (!groupId) throw new Error('Choose an enrolled group in the flow scope.');
    const g = await this.deps.db.groupRegistry.findFirst({
      where: {
        id: groupId,
        runtimeBindingId: p.runtimeBindingId,
        enrollmentStatus: 'ENROLLED',
        scopes: { some: { scopeId: p.scopeId } }
      },
      select: { id: true, chatId: true, displayName: true }
    });
    if (
      !g ||
      (!id && p.groupWid !== g.chatId) ||
      !(await this.deps.transport.getGroupCapabilities(g.chatId)).botIsAdmin
    )
      throw new Error('Current bot administrator rights on the scoped group are required.');
    return g;
  }

  private async target(p: Principal, owner: string, op: NativeWorkflowOperation, raw: unknown) {
    if (!nativeOperationEnabled(p.runtimeBindingId, 'flow', op))
      throw new Error('This workflow operation is unavailable on the account.');
    if (op === 'channel.post') {
      const cfg = (await this.deps.configFor(owner, p.scopeId)) as { flowChannelId?: string };
      const channel = z
        .string()
        .regex(/^\d+@newsletter$/)
        .parse(cfg.flowChannelId);
      const info = (await this.deps.transport.operateNativeAccount?.({ kind: 'channel.info', channel })) as
        { viewer_metadata?: { role?: string }; thread_metadata?: { name?: { text?: string } } } | undefined;
      if (!['owner', 'admin'].includes(info?.viewer_metadata?.role ?? ''))
        throw new Error('Current Channel publishing rights are required.');
      return {
        chatId: channel,
        label: [info?.thread_metadata?.name?.text, channel].filter(Boolean).join(' · ')
      };
    }
    const group = await this.group(p);
    if (op.startsWith('subgroup.')) {
      const metadata = await this.deps.transport.getGroupMetadataSnapshot(group.chatId);
      if (!metadata.isCommunity) throw new Error('Select the parent community.');
      if (op === 'subgroup.link') {
        const { childGroupId } = schemas[op].parse(raw),
          child = await this.group(p, childGroupId);
        const info = await this.deps.transport.getGroupMetadataSnapshot(child.chatId);
        if (
          info.isCommunity ||
          info.isCommunityAnnounce ||
          info.linkedParent ||
          child.chatId === group.chatId
        )
          throw new Error('Choose an unlinked ordinary subgroup.');
        return {
          chatId: group.chatId,
          label: group.displayName,
          childChatId: child.chatId,
          childName: child.displayName
        };
      }
    }
    return { chatId: group.chatId, label: group.displayName };
  }

  async call(
    p: Principal,
    action: AvailableWorkflowAction,
    method: 'describe' | 'prepare' | 'execute' | 'inspect',
    request: unknown,
    authorize: WorkflowActionCatalogDeps['authorize']
  ) {
    const op = action.nativeOperation!;
    const args = z
      .object({
        input: z.unknown(),
        operationId: z.string().optional(),
        guard: z.record(z.unknown()).optional()
      })
      .parse(request);
    if (method === 'inspect') return this.inspect(p, action.pluginId, z.string().parse(args.operationId));
    const input = schemas[op].parse(args.input),
      target = await this.target(p, action.pluginId, op, input);
    if (op === 'subgroup.link' && target.childChatId) {
      const { childGroupId } = schemas[op].parse(input);
      await authorize(
        { ...p, groupId: childGroupId, groupWid: target.childChatId },
        action.pluginId,
        action.requiredPermissions,
        action.requiredBotCapabilities
      );
    }
    const guard = {
      target: target.chatId,
      digest: workflowDigest([op, input, target.chatId, target.childChatId ?? null])
    };
    const t = await this.deps.translatorFor(p.actorIdentityId, p.scopeId);
    const lines = Object.entries(input).map(([field, value]) => {
      if (field === 'hidden') return t('core.flow.action.visibility.' + (value ? 'hidden' : 'visible'));
      if (field === 'text') return String(value);
      const detail =
        field === 'childGroupId' && target.childName ? target.childName + ' · ' + value : String(value);
      return t('core.flow.action.' + field, { value: detail });
    });
    const summary = [
      t(action.titleKey),
      t('core.flow.action.target', { target: target.label }),
      ...lines
    ].join('\n');
    if (method === 'describe') return { input, summary };
    if (method === 'prepare')
      return {
        input,
        summary,
        guard,
        effects: [{ resource: target.chatId, fields: [op], description: summary }]
      };
    if (workflowDigest(args.guard) !== workflowDigest(guard))
      throw new Error('The approved target or input changed.');
    const key = receiptKey(p, action.pluginId, z.string().parse(args.operationId));
    return this.once(p, key, { op, guard }, () => this.mutate(p, action.pluginId, op, input, target, key));
  }

  private async once(
    p: Principal,
    key: string,
    identity: unknown,
    run: () => Promise<Record<string, unknown>>
  ): Promise<WorkflowActionResult> {
    const receipt = (await executeNativeOnce(
      this.deps.db,
      p.runtimeBindingId,
      key,
      identity,
      run,
      (result) => result as Prisma.InputJsonValue
    )) as { result?: Record<string, unknown> };
    const t = await this.deps.translatorFor(p.actorIdentityId, p.scopeId);
    return receipt.result
      ? { status: 'completed', output: receipt.result, summary: t('core.flow.action.delivered') }
      : { status: 'pending', operationId: key, summary: t('core.flow.action.pending') };
  }

  private async inspect(p: Principal, owner: string, id: string): Promise<WorkflowActionResult> {
    const result = await readNativeOperation(this.deps.db, p.runtimeBindingId, receiptKey(p, owner, id));
    const t = await this.deps.translatorFor(p.actorIdentityId, p.scopeId);
    if (result?.complete && result.result)
      return {
        status: 'completed',
        output: result.result as Record<string, unknown>,
        summary: t('core.flow.action.delivered')
      };
    return { status: 'pending', operationId: id, summary: t('core.flow.action.pending') };
  }

  private async mutate(
    p: Principal,
    owner: string,
    op: NativeWorkflowOperation,
    raw: unknown,
    target: { chatId: string; childChatId?: string },
    key: string
  ): Promise<Record<string, unknown>> {
    const { db, transport, identities } = this.deps,
      { chatId } = target;
    if (op === 'channel.post') {
      if (!transport.operateNativeAccount) throw new Error('Channel transport unavailable.');
      const { text } = schemas[op].parse(raw);
      const post = z
        .object({ postId: z.string().min(1) })
        .parse(await transport.operateNativeAccount({ kind: 'channel.post', channel: chatId, text }));
      return { chatId, messageId: post.postId };
    }
    if (op === 'subgroup.create' || op === 'subgroup.link') {
      const { hidden } = schemas[op].parse(raw);
      let child = target.childChatId;
      if (op === 'subgroup.create') {
        const { title } = schemas[op].parse(raw);
        const evidence = await identities.resolveGroupParticipantEvidenceByIdentityId(p.actorIdentityId);
        const group = await transport.createCommunitySubgroupCandidate(title, chatId, evidence, undefined, {
          hidden
        });
        child = group.chatId;
      } else {
        if (!child) throw new Error('Subgroup target unavailable.');
        await transport.linkCommunityGroup(child, chatId, undefined, undefined, { hidden });
      }
      const linked = (await transport.getCommunityLinkedGroups(chatId)).find((g) => g.chatId === child);
      if (!linked || linked.isHidden !== hidden) throw new Error('Subgroup visibility requires readback.');
      return { chatId, childGroupId: child, hidden };
    }
    const { eventKey } = z.object({ eventKey: name }).parse(raw);
    const identity = { binding: p.runtimeBindingId, owner, scopeId: p.scopeId, eventKey };
    if (op === 'event.create') {
      const s = schedule.parse(raw);
      const record = await db.flowNativeEvent.upsert({
        where: { binding_owner_scopeId_eventKey: identity },
        create: { ...identity, chatId, requestId: key },
        update: {}
      });
      if (record.requestId !== key || record.chatId !== chatId)
        throw new Error('This event is already associated with another creation request.');
      const sent = await transport.sendScheduledEvent(chatId, {
        title: s.title,
        description: s.description,
        location: s.location,
        startsAt: new Date(s.startsAt),
        endsAt: s.endsAt ? new Date(s.endsAt) : undefined,
        timezone: 'UTC'
      });
      const parent = parseSerializedWhatsAppMessageId(sent?.messageId);
      if (!parent?.fromMe || parent.remoteChatId !== chatId)
        throw new Error('Missing native event parent receipt.');
      await db.flowNativeEvent.update({
        where: { id: record.id },
        data: { messageId: sent!.messageId!, stanzaId: parent.stanzaId }
      });
      return { eventKey, chatId, messageId: sent!.messageId! };
    }
    const parent = await db.flowNativeEvent.findUnique({
      where: { binding_owner_scopeId_eventKey: identity }
    });
    if (!parent?.messageId || parent.cancelled || parent.chatId !== chatId || !transport.sendNativeWebMessage)
      throw new Error('Associated event is unavailable.');
    if (op === 'event.cancel') {
      await transport.sendNativeWebMessage(chatId, { kind: 'event.cancel', messageId: parent.messageId });
      await db.flowNativeEvent.update({ where: { id: parent.id }, data: { cancelled: true } });
    } else {
      const { eventKey: _key, ...details } = schedule.parse(raw);
      await transport.sendNativeWebMessage(chatId, {
        kind: 'event.edit',
        messageId: parent.messageId,
        ...details
      });
    }
    return { eventKey, chatId, messageId: parent.messageId };
  }

  async mirror(
    p: Principal,
    action: AvailableWorkflowAction,
    result: WorkflowActionResult,
    operationId: string
  ): Promise<WorkflowActionResult> {
    if (
      result.status !== 'completed' ||
      !action.nativeEventMirror ||
      typeof result.output.eventId !== 'string'
    )
      return result;
    const event = await this.deps.db.flowNativeEvent.findUnique({
      where: {
        binding_owner_scopeId_eventKey: {
          binding: p.runtimeBindingId,
          owner: action.pluginId,
          scopeId: p.scopeId,
          eventKey: result.output.eventId
        }
      }
    });
    if (!event?.messageId) return result;
    const group = await this.deps.db.groupRegistry.findFirstOrThrow({
      where: {
        runtimeBindingId: p.runtimeBindingId,
        chatId: event.chatId,
        scopes: { some: { scopeId: p.scopeId } }
      }
    });
    const actor = { ...p, groupWid: group.chatId, groupId: group.id };
    const op = action.nativeEventMirror === 'edit' ? 'event.edit' : 'event.cancel';
    const details = op === 'event.edit' ? z.record(z.unknown()).parse(result.output.nativeEvent) : {};
    const input = { ...details, eventKey: event.eventKey };
    const target = await this.target(actor, action.pluginId, op, input);
    const key = receiptKey(actor, action.pluginId, operationId + '/native-event');
    const mirror = await this.once(actor, key, { op, input }, () =>
      this.mutate(actor, action.pluginId, op, input, target, key)
    );
    return mirror.status === 'completed' ? result : mirror;
  }
}

export async function observeFlowEventRsvp(
  db: PrismaClient,
  binding: string,
  identities: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  update: ObjectStateUpdate
) {
  if (update.payload.kind !== 'event_response' || !update.actorWid) return;
  const parent = parseSerializedWhatsAppMessageId(update.targetWaMsgId);
  if (!parent || parent.remoteChatId !== update.chatId) return;
  const event = await db.flowNativeEvent.findUnique({
    where: { binding_chatId_stanzaId: { binding, chatId: update.chatId, stanzaId: parent.stanzaId } }
  });
  if (!event || event.cancelled) return;
  const participant = await identities.resolveStableIdentity(update.actorWid);
  const when = new Date(update.occurredAt);
  await db.$executeRaw`INSERT INTO "FlowNativeRsvp" ("eventId","participantId","sourceId","occurredAt","response","guests")
    VALUES (${event.id},${participant.identityId},${update.sourceWaMsgId},${when},${update.removed ? 'none' : update.payload.response},${update.payload.guestCount ?? null})
    ON CONFLICT ("eventId","participantId") DO UPDATE SET "sourceId"=EXCLUDED."sourceId","occurredAt"=EXCLUDED."occurredAt",
    "response"=EXCLUDED."response","guests"=EXCLUDED."guests" WHERE ("FlowNativeRsvp"."occurredAt","FlowNativeRsvp"."sourceId") < (EXCLUDED."occurredAt",EXCLUDED."sourceId")`;
}
