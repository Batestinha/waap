import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { flowOutputSchema, flowCompletionActionSchema } from '../../../packages/plugin-sdk/src/flow-output';
import type { FlowPromptLock } from '../../../packages/plugin-sdk/src/flow-prompts';
import type { FlowEngine } from './flowEngine';
import type { TransportAdapter } from '../../platform/transport/transportTypes';
import { runtimeBoundPromptSubjectType } from './runtimeBoundPrompt';
import { sendFlowOutput } from './flowMediaOutput';
import { logger } from '../../platform/logging/logger';

export const FLOW_COMPLETION_APPROVAL = 'core.flow.completion.approval.v1';
export const completionPayload = z
  .object({
    chatId: z.string().min(1),
    output: flowOutputSchema.optional(),
    action: flowCompletionActionSchema.optional(),
    approveText: z.string(),
    cancelText: z.string()
  })
  .strict();

export class FlowCompletionService {
  constructor(
    private readonly db: PrismaClient,
    private readonly engine: FlowEngine,
    private readonly transport: TransportAdapter
  ) {}

  async deliver(id: string): Promise<void> {
    const binding = this.engine.workflowRuntimeBindingId;
    const row = await this.db.flowCompletionDelivery.findUnique({
      where: { flowSessionId: id },
      include: { session: true }
    });
    if (!row || row.completedAt || row.runtimeBindingId !== binding) return;
    const session = row.session;
    if (session.status !== 'COMPLETED' || !session.ownerPluginId || session.runtimeBindingId !== binding)
      throw new Error('Flow completion owner unavailable.');
    const payload = completionPayload.parse(row.payloadJson);
    if (payload.output)
      await sendFlowOutput({
        db: this.db,
        binding,
        owner: session.ownerPluginId,
        chatId: payload.chatId,
        key: 'flow-complete:' + id,
        output: payload.output,
        stores: this.engine.flowMediaStores,
        transport: this.transport
      });
    if (payload.action) {
      if (!session.scopeId || !this.engine.workflowExecutor)
        throw new Error('Scoped workflow actions are unavailable.');
      const groupWid = session.originContext === 'GROUP' ? session.originChatId : null;
      const group =
        groupWid &&
        (await this.db.groupRegistry.findFirst({
          where: {
            runtimeBindingId: binding,
            chatId: groupWid,
            chatProfiles: { some: { botProfileId: session.scopeId } }
          },
          select: { id: true }
        }));
      if (groupWid && !group) throw new Error('Original group is outside the flow scope.');
      const principal = {
        source: 'flow_completion' as const,
        runtimeBindingId: binding,
        scopeId: session.scopeId,
        actorIdentityId: session.identityId,
        ownerPluginId: session.ownerPluginId,
        chatId: session.chatId,
        ...(group && groupWid ? { groupId: group.id, groupWid } : {})
      };
      const run = await this.engine.workflowExecutor.prepare({
        principal,
        sourceKey: id,
        request: session.flowType,
        program: {
          version: 1,
          nodes: [{ id: 'completion', ...payload.action, bindings: [], conditions: [], dependsOn: [] }]
        }
      });
      if (run.status === 'awaiting_approval') {
        const digest = run.state.proposalDigest!;
        const actor = await this.db.waIdentity.findUniqueOrThrow({
          where: { id: session.identityId },
          select: { wid: true }
        });
        await this.engine.promptChoice({
          purpose: FLOW_COMPLETION_APPROVAL,
          subjectType: runtimeBoundPromptSubjectType({
            runtimeBindingId: binding,
            subjectType: 'FlowCompletion'
          }),
          subjectId: run.id,
          question: [run.state.summary, payload.approveText].join('\n\n'),
          options: [
            { id: 'confirm:' + digest, label: 'CONFIRM' },
            { id: 'cancel:' + digest, label: payload.cancelText }
          ],
          recipientWids: [actor.wid],
          eligibleVoterIdentityIds: [session.identityId],
          presentation: 'text',
          announceLock: false,
          questionSendOptions: { idempotencyKey: 'flow-approval:' + id + ':' + digest },
          expiresAt: new Date(run.state.approvalExpiresAt!)
        });
      } else if (['ready', 'running', 'pending'].includes(run.status))
        await this.engine.enqueueWorkflowRun(run.id);
    }
    await this.db.flowCompletionDelivery.updateMany({
      where: { flowSessionId: id, completedAt: null },
      data: { completedAt: new Date() }
    });
  }

  async decide(lock: FlowPromptLock): Promise<boolean> {
    if (
      lock.subjectType !==
        runtimeBoundPromptSubjectType({
          runtimeBindingId: this.engine.workflowRuntimeBindingId,
          subjectType: 'FlowCompletion'
        }) ||
      !lock.subjectId ||
      lock.selectedOptions.length !== 1
    )
      return false;
    const match = /^(confirm|cancel):([a-f0-9]{64})$/.exec(lock.selectedOptions[0]!.id);
    const run = await this.engine.workflowRuns.get(lock.subjectId);
    if (
      !match ||
      run?.state.principal.source !== 'flow_completion' ||
      run.state.principal.actorIdentityId !== lock.voterIdentityId ||
      run.state.proposalDigest !== match[2]
    )
      return false;
    if (
      run.status === 'awaiting_approval' &&
      !(await this.engine.workflowRuns.approve(
        run.id,
        lock.voterIdentityId,
        match[2]!,
        match[1] === 'confirm' ? 'confirm' : 'cancel',
        lock.flowPromptId
      ))
    )
      return false;
    if (match[1] === 'confirm') await this.engine.enqueueWorkflowRun(run.id);
    await this.engine.acknowledgePromptLock(lock.flowPromptId);
    return true;
  }

  async recover(): Promise<void> {
    if (!this.db.flowCompletionDelivery) return;
    const runtimeBindingId = this.engine.workflowRuntimeBindingId;
    let after: string | undefined;
    for (;;) {
      const rows = await this.db.flowCompletionDelivery.findMany({
        where: { runtimeBindingId, completedAt: null, ...(after ? { flowSessionId: { gt: after } } : {}) },
        orderBy: { flowSessionId: 'asc' },
        take: 50,
        select: { flowSessionId: true }
      });
      for (const row of rows)
        await this.deliver(row.flowSessionId).catch(() =>
          logger.warn({ flowSessionId: row.flowSessionId }, 'Flow completion awaits reconciliation')
        );
      if (rows.length < 50) return;
      after = rows[rows.length - 1]!.flowSessionId;
    }
  }
}
