import type { WireEffort } from './modelCatalog';
import type { AiModelTier, AiReasoningLevel } from '../../../packages/plugin-sdk/src/ai';
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/prisma';
import { monthlyLimitReached, type AssistantUsageTotals } from './aiRouting';

export const ASSISTANT_INSTALLATION_BUDGET_SETTING = 'assistant.budget.installation';
export const ASSISTANT_INSTALLATION_SUBJECT = '__installation__';
export const ASSISTANT_USAGE_MAX = 2_000_000_000;
const COUNTER_MAX = 2_147_483_647;

const limitSchema = z.number().int().min(0).max(ASSISTANT_USAGE_MAX).nullable();
export const assistantMonthlyLimitsSchema = z.object({
  monthlyCallLimit: limitSchema,
  monthlyTokenLimit: limitSchema
}).strict();
export type AssistantMonthlyLimits = z.infer<typeof assistantMonthlyLimitsSchema>;
export const NO_MONTHLY_LIMITS: AssistantMonthlyLimits = { monthlyCallLimit: null, monthlyTokenLimit: null };

export type AssistantUsageSubjectKind = 'installation' | 'account' | 'plugin' | 'task';
export interface TaskUsage { owner?: string; taskId: string; requested: AiModelTier; served: AiModelTier; model: string;
  effort?: WireEffort | undefined; minimum?: AiReasoningLevel | undefined; preferred?: AiReasoningLevel | undefined }
function taskUsageKey(pluginId: string, accountId: string, task: TaskUsage) {
  return JSON.stringify([task.owner ?? pluginId, task.taskId, task.requested, task.served, task.model, accountId,
    ...(task.effort ? [task.effort, task.minimum ?? null, task.preferred ?? null] : [])]);
}

export interface AssistantUsageCounters {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface AssistantBudgetSnapshot {
  periodKey: string;
  resetsAt: Date;
  installation: { limits: AssistantMonthlyLimits; usage: AssistantUsageCounters };
  accounts: Map<string, AssistantUsageCounters>;
}

export type AssistantBudgetReservation =
  | { kind: 'reserved' }
  | { kind: 'blocked'; subject: 'installation' | 'account' };

export interface AssistantBudgetStore {
  snapshot(now: Date): Promise<AssistantBudgetSnapshot>;
  /** Counts one call against the installation and the account, unless either has reached a limit. */
  reserveCall(input: { account: { id: string } & AssistantMonthlyLimits; pluginId: string; taskUsage?: TaskUsage | undefined; now: Date }): Promise<AssistantBudgetReservation>;
  /** Adds what the call used once it has ended. */
  recordCall(input: { accountId: string; pluginId: string; taskUsage?: TaskUsage | undefined; now: Date; failed: boolean; inputTokens: number; outputTokens: number }): Promise<void>;
}

export function usagePeriodKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function nextUsagePeriodStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export function usageTotals(counters: AssistantUsageCounters | undefined): AssistantUsageTotals {
  return { calls: counters?.calls ?? 0, tokens: (counters?.inputTokens ?? 0) + (counters?.outputTokens ?? 0) };
}

export const EMPTY_USAGE: AssistantUsageCounters = { calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 };

export function parseInstallationLimits(value: unknown): AssistantMonthlyLimits {
  const parsed = assistantMonthlyLimitsSchema.safeParse(value);
  return parsed.success ? parsed.data : NO_MONTHLY_LIMITS;
}

class BudgetBlocked extends Error {
  constructor(readonly subject: 'installation' | 'account') {
    super(`Assistant ${subject} budget reached`);
  }
}

function counters(row: { calls: number; failedCalls: number; inputTokens: number; outputTokens: number }): AssistantUsageCounters {
  return { calls: row.calls, failedCalls: row.failedCalls, inputTokens: row.inputTokens, outputTokens: row.outputTokens };
}

export class PrismaAssistantBudgetStore implements AssistantBudgetStore {
  constructor(private readonly db: PrismaClient = prisma) {}

  async installationLimits(): Promise<AssistantMonthlyLimits> {
    const setting = await this.db.botSetting.findUnique({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING }, select: { valueJson: true } });
    return parseInstallationLimits(setting?.valueJson);
  }

  async snapshot(now: Date): Promise<AssistantBudgetSnapshot> {
    const periodKey = usagePeriodKey(now);
    const [limits, rows] = await Promise.all([
      this.installationLimits(),
      this.db.assistantModelUsage.findMany({
        where: { periodKey, subjectKind: { in: ['installation', 'account'] } },
        select: { subjectKind: true, subjectId: true, calls: true, failedCalls: true, inputTokens: true, outputTokens: true }
      })
    ]);
    const installation = rows.find((row) => row.subjectKind === 'installation' && row.subjectId === ASSISTANT_INSTALLATION_SUBJECT);
    return {
      periodKey,
      resetsAt: nextUsagePeriodStart(now),
      installation: { limits, usage: installation ? counters(installation) : EMPTY_USAGE },
      accounts: new Map(rows.filter((row) => row.subjectKind === 'account').map((row) => [row.subjectId, counters(row)]))
    };
  }

  async reserveCall(input: { account: { id: string } & AssistantMonthlyLimits; pluginId: string; taskUsage?: TaskUsage | undefined; now: Date }): Promise<AssistantBudgetReservation> {
    const periodKey = usagePeriodKey(input.now);
    const installation = await this.installationLimits();
    try {
      await this.db.$transaction(async (tx) => {
        await reserve(tx, 'installation', ASSISTANT_INSTALLATION_SUBJECT, periodKey, installation, 'installation');
        await reserve(tx, 'account', input.account.id, periodKey, input.account, 'account');
        await reserve(tx, 'plugin', input.pluginId, periodKey, NO_MONTHLY_LIMITS, 'installation');
        if (input.taskUsage) await reserve(tx, 'task', taskUsageKey(input.pluginId, input.account.id, input.taskUsage), periodKey, NO_MONTHLY_LIMITS, 'installation');
      });
      return { kind: 'reserved' };
    } catch (error) {
      if (error instanceof BudgetBlocked) return { kind: 'blocked', subject: error.subject };
      throw error;
    }
  }

  async recordCall(input: { accountId: string; pluginId: string; taskUsage?: TaskUsage | undefined; now: Date; failed: boolean; inputTokens: number; outputTokens: number }): Promise<void> {
    const failed = input.failed ? 1 : 0;
    const inputTokens = clampTokens(input.inputTokens);
    const outputTokens = clampTokens(input.outputTokens);
    // Only a change writes: a successful call without token counts was already counted.
    if (!failed && !inputTokens && !outputTokens) return;
    const periodKey = usagePeriodKey(input.now);
    await this.db.$transaction(async (tx) => {
      const subjects = [['installation', ASSISTANT_INSTALLATION_SUBJECT], ['account', input.accountId], ['plugin', input.pluginId]];
      if (input.taskUsage) subjects.push(['task', taskUsageKey(input.pluginId, input.accountId, input.taskUsage)]);
      for (const [kind, id] of subjects) {
        await tx.$executeRaw`
          UPDATE "AssistantModelUsage" SET
            "failedCalls" = LEAST("failedCalls"::bigint + ${failed}, ${COUNTER_MAX})::int,
            "inputTokens" = LEAST("inputTokens"::bigint + ${inputTokens}, ${COUNTER_MAX})::int,
            "outputTokens" = LEAST("outputTokens"::bigint + ${outputTokens}, ${COUNTER_MAX})::int,
            "updatedAt" = CURRENT_TIMESTAMP
          WHERE "subjectKind" = ${kind} AND "subjectId" = ${id} AND "periodKey" = ${periodKey}`;
      }
    });
  }
}

function clampTokens(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, COUNTER_MAX) : 0;
}

/** Atomic: the conditional upsert returns no row once a limit is reached, and the whole reservation rolls back. */
async function reserve(tx: Prisma.TransactionClient, kind: AssistantUsageSubjectKind, subjectId: string, periodKey: string,
  limits: AssistantMonthlyLimits, subject: 'installation' | 'account'): Promise<void> {
  if (monthlyLimitReached(limits, undefined)) throw new BudgetBlocked(subject);
  const callLimit = limits.monthlyCallLimit;
  const tokenLimit = limits.monthlyTokenLimit;
  const rows = await tx.$queryRaw<Array<{ calls: number }>>`
    INSERT INTO "AssistantModelUsage" ("id", "subjectKind", "subjectId", "periodKey", "calls", "updatedAt")
    VALUES (${randomUUID()}, ${kind}, ${subjectId}, ${periodKey}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT ("subjectKind", "subjectId", "periodKey") DO UPDATE SET
      "calls" = LEAST("AssistantModelUsage"."calls"::bigint + 1, ${COUNTER_MAX})::int,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE (${callLimit}::int IS NULL OR "AssistantModelUsage"."calls" < ${callLimit}::int)
      AND (${tokenLimit}::int IS NULL OR "AssistantModelUsage"."inputTokens"::bigint + "AssistantModelUsage"."outputTokens" < ${tokenLimit}::int)
    RETURNING "calls"`;
  if (!rows.length) throw new BudgetBlocked(subject);
}

