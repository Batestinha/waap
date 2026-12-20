import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaWorkflowRunStore, type WorkflowRunState } from '../src/platform/workflows/store';

const databaseUrl = process.env.WABP_WORKFLOW_POSTGRES_TEST_DATABASE_URL?.trim();
const integration = databaseUrl ? describe : describe.skip;

integration('durable workflow PostgreSQL races and restart recovery', () => {
  const schema = `workflow_test_${randomUUID().replaceAll('-', '')}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let first: PrismaWorkflowRunStore;
  let second: PrismaWorkflowRunStore;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: databaseUrl! });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl!);
    url.searchParams.set('schema', schema);
    db = new PrismaClient({ datasourceUrl: url.toString() });
    const migration = readFileSync('tests/fixtures/unit-schema/20260912000100_confirmed_workflows/migration.sql', 'utf8');
    for (const statement of migration.split(';').map((part) => part.trim()).filter(Boolean)) await db.$executeRawUnsafe(statement);
    first = new PrismaWorkflowRunStore(db, 'runtime');
    second = new PrismaWorkflowRunStore(db, 'runtime');
  });

  afterAll(async () => {
    await db?.$disconnect();
    if (admin) {
      if (!/^workflow_test_[a-f0-9]{32}$/.test(schema)) throw new Error('Unexpected test schema');
      await admin.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.$disconnect();
    }
  });

  const state = (sourceKey: string): WorkflowRunState => ({ kind: 'assistant', sourceKey, request: 'Create a poll', summary: 'Create a count poll', nodes: {},
    principal: { runtimeBindingId: 'runtime', unitId: 'scope', actorIdentityId: 'requester', chatId: 'group@g.us', source: 'assistant' } });

  it('creates one run and accepts only one requester approval across competing processes', async () => {
    const records = await Promise.all([first.create(state('race'), 'preparing'), second.create(state('race'), 'preparing')]);
    expect(records[0]!.id).toBe(records[1]!.id);
    const proposal = await first.propose(records[0]!, new Date(Date.now() + 60000));
    const digest = proposal.state.proposalDigest!;
    expect(await second.approve(proposal.id, 'another-user', digest, 'confirm')).toBe(false);
    expect((await Promise.all([first.approve(proposal.id, 'requester', digest, 'confirm'), second.approve(proposal.id, 'requester', digest, 'confirm')])).filter(Boolean)).toHaveLength(1);
    expect(await db.workflowApproval.count({ where: { runId: proposal.id } })).toBe(1);
    const claims = await Promise.all([first.claim(proposal.id), second.claim(proposal.id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claimed = claims.find(Boolean)!;
    const stale = structuredClone(claimed);
    claimed.state.nodes.poll = { status: 'pending', attempts: 1, result: { status: 'pending', operationId: 'publication', summary: 'Publishing' } };
    expect(await first.save(claimed)).toBe(true);
    expect(await second.save(stale)).toBe(false);
    await first.release(claimed);
    const restarted = new PrismaWorkflowRunStore(db, 'runtime');
    expect((await restarted.get(proposal.id))?.state.nodes.poll?.result).toMatchObject({ operationId: 'publication', status: 'pending' });
    expect(await db.workflowNodeExecution.count({ where: { runId: proposal.id } })).toBe(1);
    const review = await restarted.propose((await restarted.get(proposal.id))!, new Date(Date.now() + 60000));
    expect(review.state.proposalDigest).not.toBe(digest);
    expect(await first.approve(review.id, 'requester', digest, 'confirm')).toBe(false);
    expect(await first.approve(review.id, 'requester', review.state.proposalDigest!, 'confirm')).toBe(true);
    expect(await db.workflowApproval.count({ where: { runId: proposal.id } })).toBe(2);
  });

  it('recovers expired ownership and fences a cancelled task against a late worker write', async () => {
    const run = await first.create(state('lease'), 'ready');
    const claimed = (await first.claim(run.id))!;
    await db.workflowRun.update({ where: { id: run.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    const recovered = (await second.claim(run.id))!;
    expect(recovered.leaseToken).not.toBe(claimed.leaseToken);
    expect(await first.save(claimed)).toBe(false);
    expect(await first.cancel(run.id, 'requester')).toBe(true);
    recovered.status = 'completed';
    expect(await second.save(recovered)).toBe(false);
    expect((await first.get(run.id))?.status).toBe('cancelled');
  });
});
