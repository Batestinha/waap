import { describe, expect, it, vi } from 'vitest';
import { FlowPromptStatus } from '@prisma/client';
import { FlowEngine } from '../src/adminBot/flows/flowEngine';
import { MockTransportAdapter } from './support/transportTypes';

describe('assistant proposal reply resolution', () => {
  it('treats the proposal body and confirmation choice as one active prompt', async () => {
    const digest = 'approved-digest';
    const prompt = {
      purpose: 'official.nl-assistant.task.confirm.v1', subjectType: 'AssistantTask', subjectId: 'task-1',
      status: FlowPromptStatus.OPEN, expiresAt: new Date(Date.now() + 60_000),
      eligibleVoterIdentityIdsJson: ['requester'], optionsJson: [{ id: `confirm:${digest}` }]
    };
    const findUnique = vi.fn(async ({ where }: { where: { pollWaMsgId: string } }) =>
      ['proposal-body', 'confirmation-choice'].includes(where.pollWaMsgId)
        ? { chatId: 'group@g.us', flowPrompt: prompt } : null);
    const engine = new FlowEngine(new MockTransportAdapter('bot@mock'),
      { flowPromptMessage: { findUnique } } as never, undefined, undefined, 'runtime');
    const run = { id: 'task-1', status: 'awaiting_approval', state: {
      kind: 'assistant', proposalDigest: digest, approvalExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      principal: { runtimeBindingId: 'runtime', scopeId: 'scope', actorIdentityId: 'requester', chatId: 'group@g.us' }
    } };
    vi.spyOn(engine, 'workflowRuns', 'get').mockReturnValue({ get: vi.fn(async () => run) } as never);
    const input = { chatId: 'group@g.us', actorIdentityId: 'requester', scopeId: 'scope', purpose: prompt.purpose };

    expect((await engine.resolveAssistantProposalReply({ ...input, quotedMessageId: 'proposal-body' }))?.id).toBe('task-1');
    expect((await engine.resolveAssistantProposalReply({ ...input, quotedMessageId: 'confirmation-choice' }))?.id).toBe('task-1');
    expect(await engine.resolveAssistantProposalReply({ ...input, actorIdentityId: 'other', quotedMessageId: 'proposal-body' })).toBeUndefined();
    prompt.optionsJson = [{ id: 'confirm:old-digest' }];
    expect(await engine.resolveAssistantProposalReply({ ...input, quotedMessageId: 'proposal-body' })).toBeUndefined();
  });
});
