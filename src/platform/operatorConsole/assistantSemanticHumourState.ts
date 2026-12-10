import type { Prisma } from '@prisma/client';
import { resolveAssistantScopeLocality } from '../nlAssistant/aiRouting';
import { voiceSource } from '../nlAssistant/namedVoices';
import {
  defaultSemanticHumour, readSemanticHumourPolicy, semanticHumourQuotaRemaining
} from '../nlAssistant/palhacoteCoreSemanticConfig';
import { humourAccountOptions } from '../nlAssistant/palhacoteCoreSemanticProvider';

export async function semanticHumourState(db: Prisma.TransactionClient, binding: string, accountId: string,
  scopeId: string, botIdentityId: string, profileId: string | undefined, canLearn: boolean) {
  const stored = await readSemanticHumourPolicy(db, accountId, scopeId, botIdentityId);
  const config = stored?.config ?? defaultSemanticHumour;
  const accounts = await humourAccountOptions(db);
  const localReady = accounts.some(account => account.id === config.localAccountId && account.provider === 'ollama');
  if (!profileId || config.mode === 'deterministic') return { config, accounts, status: 'deterministic' as const };
  const cloudReady = config.mode === 'hybrid' &&
    accounts.some(account => account.id === config.cloudAccountId && account.provider === 'openai') &&
    await resolveAssistantScopeLocality(db, scopeId) !== 'local-only';
  const source = { profileId, ...voiceSource({ scopeId, botIdentityId }) };
  const [candidates, remaining, evidence] = await Promise.all([
    db.assistantHumourCandidate.groupBy({ by: ['status'], where: source,
      _count: { _all: true }, _sum: { cacheHits: true, inputTokens: true, outputTokens: true } }),
    semanticHumourQuotaRemaining(db, binding, scopeId, botIdentityId, config, new Date()),
    Promise.all([
      db.assistantScopeEvidence.count({ where: { ...source, practice: { startsWith: 'humour|' }, semanticCandidateId: null } }),
      db.assistantScopeEvidence.count({ where: { ...source, semanticCandidateId: { not: null } } })
    ])
  ]);
  const statuses = Object.fromEntries(candidates.map(row => [row.status, row._count._all]));
  const limited = !remaining.dailyRemaining || !remaining.monthlyRemaining ||
    (!localReady && (!remaining.cloudDailyRemaining || !remaining.cloudMonthlyRemaining));
  const status = !canLearn ? 'paused' as const : !localReady && !cloudReady ? 'unavailable' as const
    : limited ? 'budget' as const : 'enabled' as const;
  return { config, accounts, status, cloudReady, metrics: {
    candidates: candidates.reduce((total, row) => total + row._count._all, 0),
    queueDepth: ['pending', 'budget', 'unavailable', 'error'].reduce((sum, key) => sum + (statuses[key] ?? 0), 0),
    accepted: statuses.humour ?? 0,
    deterministicEvidence: evidence[0],
    semanticEvidence: evidence[1],
    ambiguous: statuses.ambiguous ?? 0,
    rejected: ['other', 'boundary', 'ineligible', 'invalid', 'oversize'].reduce((sum, key) => sum + (statuses[key] ?? 0), 0),
    errors: (statuses.error ?? 0) + (statuses.exhausted ?? 0),
    cacheHits: candidates.reduce((total, row) => total + (row._sum.cacheHits ?? 0), 0),
    inputTokens: candidates.reduce((total, row) => total + (row._sum.inputTokens ?? 0), 0),
    outputTokens: candidates.reduce((total, row) => total + (row._sum.outputTokens ?? 0), 0),
    ...remaining
  } };
}
