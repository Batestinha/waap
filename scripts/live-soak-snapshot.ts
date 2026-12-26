#!/usr/bin/env node
import { PrismaClient } from '@prisma/client';
import { loadConfig } from '../src/platform/config/runtimeConfig';
import { createJobQueue } from '../src/platform/jobs/queue';

async function main(): Promise<void> {
  const label = process.argv[2] ?? process.env.SOAK_LABEL ?? 'snapshot';
  const db = new PrismaClient();
  const queue = createJobQueue(loadConfig());
  try {
    const outboxRows = await db.outboxMessage.groupBy({
      by: ['status'],
      _count: { _all: true }
    });
    const result = {
      label,
      at: new Date().toISOString(),
      queue: await queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed', 'paused'),
      outbox: Object.fromEntries(outboxRows.map((row) => [row.status, row._count._all])),
      auditCount: await db.auditLog.count(),
      waMessages: await db.waMessage.count(),
      waMessagesFromMe: await db.waMessage.count({ where: { fromMe: true } }),
      waMessagesFromOthers: await db.waMessage.count({ where: { fromMe: false } }),
      groupRegistry: await db.groupRegistry.count(),
      coveredGroups: await db.unitCoverage.count(),
      flowPrompts: await db.flowPrompt.count(),
      jobRecords: await db.jobRecord.count()
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await queue.close();
    await db.$disconnect();
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
