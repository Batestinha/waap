import { describe, expect, it } from 'vitest';
import { OperatorConsoleOperationsService } from '../src/platform/operatorConsole/operationsService';

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const proposal = (id: string, approvalExpiresAt?: string) =>
  ({ id, status: 'awaiting_approval', stateJson: { kind: 'assistant', ...(approvalExpiresAt && { approvalExpiresAt }) } });

function health(rows: unknown[], openPrompts: string[] = []) {
  const db = {
    workflowRun: { findMany: async () => rows },
    flowPrompt: { findMany: async ({ where }: { where: { subjectId: { in: string[] } } }) =>
      openPrompts.filter(id => where.subjectId.in.includes(id)).map(subjectId => ({ subjectId })) }
  };
  return OperatorConsoleOperationsService.prototype.assistantWorkflowHealth.call({ db } as never);
}

describe('stalled assistant workflows', () => {
  it('leaves out a proposal whose approval expired unanswered', async () => {
    expect(await health([proposal('old', inMinutes(-60 * 24 * 90)), proposal('just-expired', inMinutes(-1))]))
      .toEqual({ stalled: 0, preparing: 0, undeliveredProposals: 0 });
  });

  it('still counts a proposal that was never delivered, one without an expiry, and a run stuck in preparation', async () => {
    expect(await health([proposal('lost', inMinutes(8)), proposal('no-expiry'), proposal('asked', inMinutes(8)),
      { id: 'stuck', status: 'preparing', stateJson: {} }], ['asked']))
      .toEqual({ stalled: 3, preparing: 1, undeliveredProposals: 2 });
  });
});
