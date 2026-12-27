import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { NativeWorkflowActions, observeFlowEventRsvp } from '../src/platform/workflows/nativeActions';
import { WorkflowActionCatalog } from '../src/platform/workflows/actionCatalog';
import {
  nativeWorkflowAction,
  type NativeWorkflowOperation,
  type WorkflowNode
} from '../packages/plugin-sdk/src/workflows';
import { sendFlowOutput } from '../src/adminBot/flows/flowMediaOutput';
import { FlowCompletionService } from '../src/adminBot/flows/flowCompletion';
import { scopedFlowEngine } from '../src/adminBot/flows/pluginFlowOwner';
import { FlowEngine } from '../src/adminBot/flows/flowEngine';
import type { PluginManifest } from '../packages/plugin-sdk/src/manifest';
import type { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { MockTransportAdapter } from './support/transportTypes';

describe.skipIf(!process.env.WABP_NATIVE_TEST_DATABASE_URL)(
  'scoped flow actions and media in PostgreSQL',
  () => {
    const db = new PrismaClient({ datasourceUrl: process.env.WABP_NATIVE_TEST_DATABASE_URL ?? 'postgresql://test@127.0.0.1:1/disabled' });
    const binding = 'action-' + randomUUID(),
      owner = 'fixture.events',
      actor = binding + '-actor',
      peer = '12025550166@c.us',
      channel = '12345@newsletter';
    const chat = '120363000000011111@g.us',
      child = '120363000000022222@g.us';
    const unitId = binding,
      p = {
        source: 'flow_completion' as const,
        runtimeBindingId: binding,
        ownerPluginId: owner,
        unitId,
        groupId: binding,
        groupWid: chat,
        chatId: chat,
        actorIdentityId: actor
      };
    let childPermission = true;
    let allowed = true,
      role = 'owner',
      linked: { chatId: string; isHidden: boolean }[] = [],
      configuredChannel = channel;
    const identities = {
      resolveStableIdentity: async () => ({ identityId: actor }),
      resolveGroupParticipantEvidenceByIdentityId: async () => ({})
    } as unknown as IdentityAddressService;
    const transport = Object.assign(new MockTransportAdapter(), {
      sendText: vi.fn(async (dest: string) => ({ messageId: 'true_' + dest + '_' + randomUUID() })),
      operateNativeAccount: vi.fn(async (input) =>
        input.kind === 'channel.info'
          ? { viewer_metadata: { role }, thread_metadata: { name: { text: 'Fixture news' } } }
          : { postId: 'publication' }
      ),
      sendScheduledEvent: vi.fn(async () => ({ messageId: 'true_' + chat + '_EVENT' })),
      sendNativeWebMessage: vi.fn(async (_chatId: string, _message: unknown) => ({ messageId: 'true_' + chat + '_EDIT' })),
      getGroupCapabilities: vi.fn(async () => ({ botIsAdmin: true })),
      getGroupMetadataSnapshot: vi.fn(async (id: string) => ({ isCommunity: id === chat })),
      getCommunityLinkedGroups: vi.fn(async () => linked),
      linkCommunityGroup: vi.fn(async (id, _parent, _opts, _p, options) => {
        linked = [{ chatId: id, isHidden: options.hidden }];
      }),
      createCommunitySubgroupCandidate: vi.fn(async (_title, _parent, _actor, _opts, options) => {
        linked = [{ chatId: child, isHidden: options.hidden }];
        return { chatId: child };
      }),
      sendNativeAlbumPart: vi.fn(async (_chat, _request, part) => ({
        messageId: 'true_' + chat + '_' + part.kind + (part.index ?? '')
      }))
    });
    const a = (op: NativeWorkflowOperation) => nativeWorkflowAction(owner, op, 'fixture.manage');
    const manifest = {
      pluginId: owner,
      workflowActions: (
        [
          'event.create',
          'event.edit',
          'event.cancel',
          'channel.post',
          'subgroup.create',
          'subgroup.link'
        ] as const
      ).map(a)
    } as PluginManifest;
    const native = new NativeWorkflowActions({
      db,
      transport,
      identities,
      configFor: async () => ({ flowChannelId: configuredChannel }),
      translatorFor: async () => (key, params) => key + ' ' + Object.values(params ?? {}).join(' ')
    });
    const deps = {
      native,
      manifests: () => [manifest],
      enabled: async () => true,
      authorize: async (target: typeof p) => {
        if (!allowed || (target.groupId === binding + '-child' && !childPermission))
          throw new Error('denied');
      },
      services: { forPlugin: () => ({ call: vi.fn() }) }
    };
    const catalog = new WorkflowActionCatalog(deps);
    async function prepare(op: NativeWorkflowOperation, input: Record<string, unknown>) {
      const node: WorkflowNode = {
        id: 'one',
        actionId: a(op).actionId,
        version: 1,
        input,
        bindings: [],
        conditions: [],
        dependsOn: []
      };
      return { ...node, prepared: await catalog.prepare(p, node) };
    }
    beforeAll(async () => {
      await db.whatsAppAccount.create({ data: { id: binding, displayName: binding } });
      await db.whatsAppSession.create({
        data: { id: binding, whatsAppAccountId: binding, localAuthPath: binding }
      });
      await db.runtimeBinding.create({
        data: { id: binding, whatsAppAccountId: binding, whatsAppSessionId: binding }
      });
      await db.botProfile.create({
        data: { id: unitId, kind: 'GROUP_BUNDLE', whatsAppAccountId: binding, name: unitId }
      });
      await db.bot.create({ data: { id: binding, name: binding, whatsAppAccountId: binding } });
      await db.unit.create({ data: { id: unitId, kind: 'COMMUNITY', name: unitId, rootChatId: chat,
        chats: { create: [{ chatId: chat, origin: 'ROOT' }, { chatId: child, origin: 'GOVERNOR_DERIVED' }] } } });
      await db.unitProfile.create({ data: { unitId, profileId: unitId } });
      await db.unitAuthority.create({ data: { unitId, soloBotId: binding, defaultProfileId: unitId } });
      for (const [id, address] of [
        [binding, chat],
        [binding + '-child', child]
      ] as const)
        await db.groupRegistry.create({
          data: {
            id,
            runtimeBindingId: binding,
            chatId: address,
            displayName: 'Fixture ' + id,
            enrollmentStatus: 'ENROLLED'
          }
        });
      await db.waIdentity.create({
        data: { id: actor, wid: peer, aliases: { create: [{ wid: peer, source: 'test' }] } }
      });
    });
    afterAll(async () => {
      vi.unstubAllEnvs();
      await db.flowPrompt.deleteMany({ where: { eligibleVoterIdentityIdsJson: { equals: [actor] } } });
      await db.flowNativeEvent.deleteMany({ where: { binding } });
      await db.jobRecord.deleteMany({
        where: { type: 'whatsapp.native.intent.v1', payloadJson: { path: ['binding'], equals: binding } }
      });
      await db.unitAuthority.delete({ where: { unitId } });
      await db.bot.delete({ where: { id: binding } });
      await db.whatsAppAccount.delete({ where: { id: binding } });
      await db.waIdentity.delete({ where: { id: actor } });
      await db.$disconnect();
    });
    it('rechecks the actor, scoped Channel, publishing rights and guard before posting once', async () => {
      expect(await catalog.list({ ...p, ownerPluginId: 'other' })).toEqual([]);
      const node = await prepare('channel.post', { text: 'Fixture news' }),
        id = randomUUID();
      expect(node.prepared.summary).toContain('Fixture news');
      allowed = false;
      await expect(catalog.execute(p, node, node.input, id, {})).rejects.toThrow();
      allowed = true;
      role = 'guest';
      await expect(catalog.execute(p, node, node.input, id, {})).rejects.toThrow(/rights/);
      role = 'admin';
      configuredChannel = '666@newsletter';
      await expect(catalog.execute(p, node, node.input, id, {})).rejects.toThrow(/changed/);
      configuredChannel = channel;
      for (let i = 0; i < 2; i++)
        expect((await catalog.execute(p, node, node.input, id, {})).status).toBe('completed');
      expect((await catalog.inspect(p, node, id)).status).toBe('completed');
      expect(
        transport.operateNativeAccount.mock.calls.filter(([op]) => op.kind === 'channel.post')
      ).toHaveLength(1);
    });
    it('uses the associated event for edits and cancellation and reduces reordered RSVPs without a flow', async () => {
      const input = { eventKey: 'saved-event', title: 'Picnic', startsAt: '2027-01-02T10:00:00Z' };
      const created = await prepare('event.create', input);
      expect((await catalog.execute(p, created, input, 'create', {})).status).toBe('completed');
      const event = await db.flowNativeEvent.findFirstOrThrow({
        where: { binding, eventKey: input.eventKey }
      });
      const update = (seconds: number, response: 'going' | 'not_going') => ({
        chatId: chat,
        targetWaMsgId: event.messageId!,
        actorWid: peer,
        sourceWaMsgId: 'response-' + seconds,
        removed: false,
        occurredAt: new Date(1000 * seconds),
        payload: { kind: 'event_response' as const, version: 1 as const, response }
      });
      for (const u of [update(3, 'going'), update(1, 'not_going'), update(3, 'going')])
        await observeFlowEventRsvp(db, binding, identities, u);
      expect(await db.flowNativeRsvp.findMany({ where: { eventId: event.id } })).toMatchObject([
        { participantId: actor, response: 'going' }
      ]);
      const edit = await prepare('event.edit', { ...input, title: 'Changed' }),
        cancel = await prepare('event.cancel', { eventKey: input.eventKey });
      await catalog.execute(p, edit, edit.input, 'edit', {});
      await catalog.execute(p, cancel, cancel.input, 'cancel', {});
      expect(transport.sendNativeWebMessage.mock.calls.map((args) => args[1])).toEqual([
        expect.objectContaining({ kind: 'event.edit', messageId: event.messageId }),
        { kind: 'event.cancel', messageId: event.messageId }
      ]);
      expect((await db.flowNativeEvent.findUniqueOrThrow({ where: { id: event.id } })).cancelled).toBe(true);
      await observeFlowEventRsvp(
        db,
        binding,
        identities,
        update(5, 'not_going')
      );
      expect((await db.flowNativeRsvp.findFirstOrThrow({ where: { eventId: event.id } })).response).toBe(
        'going'
      );
    });
    it('restricts subgroup linking to enrolled children and verifies approved visibility', async () => {
      await expect(
        prepare('subgroup.link', { childGroupId: 'another-scope', hidden: true })
      ).rejects.toThrow();
      const node = await prepare('subgroup.link', { childGroupId: binding + '-child', hidden: true });
      expect(node.prepared.summary).toContain('visibility.hidden');
      childPermission = false;
      await expect(catalog.execute(p, node, node.input, 'link', {})).rejects.toThrow('denied');
      childPermission = true;
      await catalog.execute(p, node, node.input, 'link', {});
      expect(linked).toEqual([{ chatId: child, isHidden: true }]);
      const create = await prepare('subgroup.create', { title: 'Visible group', hidden: false });
      await catalog.execute(p, create, create.input, 'sub-create', {});
      expect(linked).toEqual([{ chatId: child, isHidden: false }]);
    });
    it('recovers the album manifest without rereading delivered items or resending the parent', async () => {
      const mediaIds = [randomUUID(), randomUUID()],
        buf = Buffer.from('fixture'),
        read = vi.fn(async (id: string) => ({
          buffer: buf,
          media: {
            id,
            pluginId: owner,
            messageId: id,
            filename: 'test.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: buf.length,
            sha256: createHash('sha256').update(buf).digest('hex'),
            createdAt: new Date().toISOString()
          }
        }));
      const input = {
        db,
        binding,
        key: 'album',
        owner,
        chatId: chat,
        output: { kind: 'album' as const, mediaIds },
        transport,
        stores: { forPlugin: () => ({ read, stageMessage: vi.fn(), delete: vi.fn() }) }
      };
      await sendFlowOutput(input);
      read.mockRejectedValue(new Error('items released'));
      await sendFlowOutput(input);
      expect(transport.sendNativeAlbumPart.mock.calls.map((r) => r[2].kind)).toEqual([
        'parent',
        'item',
        'item'
      ]);
    });
    it('persists completion with the original plugin and actor and restores one typed approval after restart', async () => {
      const t = (key: string) => key,
        engine = new FlowEngine(transport, db, undefined, undefined, binding, t);
      engine.configureWorkflowActions(deps);
      const definition = {
        flowType: binding + '.complete',
        initialStepId: 'value',
        context: 'private' as const,
        timeoutMinutes: 10,
        t,
        completionReply: false as const,
        steps: { value: { id: 'value', kind: 'text' as const, prompt: 'Text' } },
        completionAction: () => ({
          actionId: a('channel.post').actionId,
          version: 1,
          input: { text: 'approved text' }
        })
      };
      const msg = {
        id: 'false_' + peer + '_SAMPLE',
        timestamp: new Date(),
        chatId: peer,
        fromMe: false,
        context: 'private' as const,
        type: 'chat',
        senderWid: peer,
        authorWid: peer,
        body: 'go',
        hasMedia: false,
        links: [],
        mentions: []
      };
      const { flowSessionId } = await scopedFlowEngine(engine, owner).startFlow({
        definition,
        message: msg,
        unitId
      });
      await engine.handleFlowInput(msg, 'finish');
      const row = await db.flowCompletionDelivery.findUniqueOrThrow({
        where: { flowSessionId },
        include: { session: true }
      });
      expect(row.session).toMatchObject({ status: 'COMPLETED', ownerPluginId: owner, identityId: actor });
      const restarted = new FlowEngine(transport, db, undefined, undefined, binding, t);
      restarted.configureWorkflowActions(deps);
      const service = new FlowCompletionService(db, restarted, transport);
      await service.deliver(flowSessionId);
      const prompts = await db.flowPrompt.findMany({
        where: {
          purpose: 'core.flow.completion.approval.v1',
          deliveryKey: { startsWith: 'flow-approval:' + flowSessionId }
        }
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]!.status).toBe('OPEN');
      const result = await restarted.observePlainReply({
        chatId: peer,
        voterWid: peer,
        body: '1',
        fromMe: false,
        transport
      });
      expect(result).toMatchObject({ handled: true, locked: false });
      const posts = () =>
        transport.operateNativeAccount.mock.calls.filter(([op]) => op.kind === 'channel.post').length;
      const before = posts();
      vi.spyOn(restarted, 'enqueueWorkflowRun').mockImplementation(async (id) => {
        await restarted.workflowExecutor!.run(id);
      });
      const approval = await restarted.observePlainReply({
        chatId: peer,
        voterWid: peer,
        body: 'CONFIRM',
        fromMe: false,
        transport
      });
      expect(approval).toMatchObject({ handled: true, locked: true });
      if (!approval.handled || !approval.locked) throw new Error('Approval missing');
      await restarted.dispatchPromptLock(approval.lock, transport);
      await service.deliver(flowSessionId);
      expect(posts()).toBe(before + 1);
    });
  }
);
