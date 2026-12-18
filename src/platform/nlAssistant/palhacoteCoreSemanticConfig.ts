import { z } from 'zod';
import type { Prisma } from '@prisma/client';

const limit = (max: number, fallback: number, min = 1) => z.number().int().min(min).max(max).default(fallback);

const fields = z.object({
  mode: z.enum(['deterministic', 'semantic']).default('deterministic'),
  dailyRequests: limit(1000, 20, 0),
  monthlyRequests: limit(10000, 300, 0),
  dailyEscalations: limit(100, 2, 0),
  monthlyEscalations: limit(1000, 20, 0),
  inputBytes: limit(24576, 8192, 4096),
  outputTokens: limit(4096, 768, 256),
  batchSize: limit(8, 3),
  intervalSeconds: limit(3600, 60, 15),
  timeoutSeconds: limit(90, 25, 3),
  retries: limit(3, 1, 0),
  maxCandidates: limit(2000, 256, 8),
  retentionDays: limit(90, 30),
  historyDays: limit(7, 0, 0)
}).strict();
export const semanticHumourPatch = fields.partial();
/** Settings saved before the AI router chose the accounts: a unit that was local-only keeps off the cloud. */
function routedConfig(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { localAccountId: _local, cloudAccountId: _cloud, ...rest } = value as Record<string, unknown>;
  if (rest.mode === 'hybrid') return { ...rest, mode: 'semantic' };
  if (rest.mode === 'local') return { ...rest, mode: 'semantic', dailyEscalations: 0, monthlyEscalations: 0 };
  return rest;
}
export const semanticHumourConfig = z.preprocess(routedConfig, fields);
export type SemanticHumourConfig = z.infer<typeof semanticHumourConfig>;
export const defaultSemanticHumour = semanticHumourConfig.parse({});
/** Whether a unit lets eligible remarks go to a cloud account at all. Either limit at 0 keeps them on this host. */
export function semanticHumourCloudAllowed(config: SemanticHumourConfig): boolean {
  return config.mode === 'semantic' && config.dailyEscalations > 0 && config.monthlyEscalations > 0;
}
const storedConfig = z.object({ enabledAt: z.string().datetime(), config: semanticHumourConfig }).strict();
export type SemanticHumourPolicy = z.infer<typeof storedConfig>;

export function semanticHumourSetting(whatsAppAccountId: string, scopeId: string, botIdentityId: string) {
  return { whatsAppAccountId, key: 'assistant.personality.semanticHumour.' + botIdentityId + '.' + scopeId };
}
export async function readSemanticHumourPolicy(db: Prisma.TransactionClient, accountId: string, scopeId: string, botIdentityId: string) {
  const setting = await db.runtimeSetting.findUnique({
    where: { whatsAppAccountId_key: semanticHumourSetting(accountId, scopeId, botIdentityId) }, select: { valueJson: true }
  });
  const result = storedConfig.safeParse(setting?.valueJson);
  return result.success ? result.data : undefined;
}

export function semanticHumourSince(policy: SemanticHumourPolicy, archiveSince: Date) {
  return new Date(Math.max(+archiveSince, Date.parse(policy.enabledAt) - policy.config.historyDays * 86_400_000));
}

export function semanticHumourQuotaKey(scopeId: string, cloud = false) {
  return 'official.nl-assistant.humour.' + scopeId + (cloud ? '.cloud' : '');
}

/** Read the same UTC daily and monthly counters the classifier reserves before dispatch. */
export async function semanticHumourQuotaRemaining(db: Prisma.TransactionClient, binding: string, scopeId: string, botIdentityId: string,
  config: SemanticHumourConfig, now: Date) {
  const date = now.toISOString();
  const general = semanticHumourQuotaKey(scopeId);
  const cloud = semanticHumourQuotaKey(scopeId, true);
  const counts = await db.pluginQuotaUsage.findMany({ where: { runtimeBindingId: binding, identityId: botIdentityId, provider: 'semantic-humour',
    pluginId: { in: [general, cloud] }, periodKey: { in: [date.slice(0, 10), date.slice(0, 7)] } },
    select: { pluginId: true, periodKind: true, requestCount: true } });
  const used = (key: string, period: string) => counts.find(row => row.pluginId === key && row.periodKind === period)?.requestCount ?? 0;
  const cloudToday = used(cloud, 'day');
  return {
    localToday: used(general, 'day') - cloudToday, cloudToday,
    cloudDailyRemaining: Math.max(0, config.dailyEscalations - cloudToday),
    cloudMonthlyRemaining: Math.max(0, config.monthlyEscalations - used(cloud, 'month')),
    dailyRemaining: Math.max(0, config.dailyRequests - used(general, 'day')),
    monthlyRemaining: Math.max(0, config.monthlyRequests - used(general, 'month'))
  };
}
