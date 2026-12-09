import { legacyStructuredEffort, type WireEffort } from '../nlAssistant/modelCatalog';
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { assistantAccountModelFactory, FailoverAssistantModel, PrismaAssistantAccountRouteStore, type AssistantAccountRecord } from '../nlAssistant/accounts';
import { PrismaAssistantBudgetStore } from '../nlAssistant/aiBudget';
import { assistantAccountContextTokens, resolveAssistantScopeLocality, type AssistantLocalityInput } from '../nlAssistant/aiRouting';
import { modelCandidates, translationTask } from '../nlAssistant/modelTiers';
import type { AiModelTier, PluginAiReasoning } from '../../../packages/plugin-sdk/src/ai';
import { normalizeLocale } from './locale';
import { qualificationEvidence, translationCorpus } from './translationQualification';
import { prepareTranslationBatch } from './translationBatch';
import type { LanguagePackTranslationEntry, TranslationProvider, TranslationProviderInput, TranslationProviderResult } from './languagePackTranslation';

export const PACK_TRANSLATION_TASK = 'core.language-pack';
export class NoQualifiedTranslationRoute extends Error {}
export interface TranslationContext {
  feature: string;
  taskId?: string | undefined;
  tier?: AiModelTier | undefined;
  reasoning?: PluginAiReasoning | undefined;
  scopeId?: string | null | undefined;
  accountId?: string | undefined;
  localOnly?: boolean | undefined;
  accountWidePrivate?: boolean | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  signal?: AbortSignal | undefined;
}

export function qualificationPrefix(source: string, target: string): string {
  return `i18n.translationQualification.v1:${normalizeLocale(source)}:${normalizeLocale(target)}:`;
}
type TranslationModel = AssistantLocalityInput & { selectedEffort?: WireEffort | undefined; reasoningEffort?: string | null | undefined;
  catalogModel?: { revision?: string | undefined } };

function hash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
export function qualificationFingerprint(account: TranslationModel): string {
  return hash(['v2', account.provider, account.accessType, account.model, account.endpoint, account.catalogModel?.revision ?? null,
    account.selectedEffort ?? legacyStructuredEffort(account)]);
}

export function translationApproved(approved: Set<string>, account: TranslationModel): boolean {
  if (approved.has(qualificationFingerprint(account))) return true;
  // V1 recorded neither local digests nor which of two possible OpenAI controls was used.
  if (account.catalogModel?.revision || (account.provider === 'openai' && account.accessType === 'api' && /^(?:gpt-5|o[134])/u.test(account.model))) return false;
  return (account.selectedEffort ?? legacyStructuredEffort(account)) === legacyStructuredEffort(account)
    && approved.has(hash([account.provider, account.accessType, account.model, account.endpoint]));
}

export async function qualifiedTranslationFingerprints(db: PrismaClient, source: string, target: string) {
  const prefix = qualificationPrefix(source, target);
  const rows = await db.botSetting.findMany({ where: { key: { startsWith: prefix } }, select: { key: true, valueJson: true } });
  return new Set(rows.filter(row => qualificationEvidence.safeParse(row.valueJson).success).map(row => row.key.slice(prefix.length)));
}

export class RoutedTranslationProvider implements TranslationProvider {
  readonly name = 'router';
  constructor(private readonly db: PrismaClient, private readonly config: AppConfig, private readonly context: TranslationContext) {}

  async translateBatch(input: TranslationProviderInput): Promise<TranslationProviderResult[]> {
    return this.run(input);
  }

  /** The qualification CLI alone supplies an account here, with its fixed public corpus. */
  async evaluate(input: TranslationProviderInput, candidateAccountId: string, fingerprint?: string): Promise<TranslationProviderResult[]> {
    const corpus = translationCorpus(input.sourceLocale, input.targetLocale);
    for (const entry of input.entries) {
      if (entry.namespace !== 'benchmark' || !corpus.some(row => String(row.id) === entry.key && row.source === entry.source)) {
        throw new Error('Qualification accepts only the public benchmark.');
      }
    }
    if (!fingerprint) {
      const account = await this.db.assistantModelAccount.findUniqueOrThrow({ where: { id: candidateAccountId } });
      fingerprint = qualificationFingerprint(account);
    }
    return this.run(input, { id: candidateAccountId, fingerprint });
  }

  private async run(input: TranslationProviderInput, candidate?: { id: string; fingerprint: string }): Promise<TranslationProviderResult[]> {
    if (!input.entries.length) return [];
    const source = normalizeLocale(input.sourceLocale);
    const target = normalizeLocale(input.targetLocale);
    const approved = candidate ? new Set<string>() : await qualifiedTranslationFingerprints(this.db, source, target);
    const store = new PrismaAssistantAccountRouteStore(this.db, 'translation');
    const eligible = (account: AssistantAccountRecord) =>
      (!this.context.provider || account.provider === this.context.provider) && (!this.context.model || account.model === this.context.model) &&
      (candidate ? account.id === candidate.id && qualificationFingerprint(account) === candidate.fingerprint
        : translationApproved(approved, account));
    const tier = this.context.tier ?? translationTask.tier;
    const eligibleAccounts = (await store.listActive()).flatMap(account => modelCandidates(account, tier, this.context.reasoning)).filter(eligible);
    if (!eligibleAccounts.length) throw Object.assign(new NoQualifiedTranslationRoute(`No qualified translation account for ${source} → ${target}.`), { statusCode: 503 });
    const contextSize = Math.min(...eligibleAccounts.map(assistantAccountContextTokens));
    const router = new FailoverAssistantModel({
      store, budget: new PrismaAssistantBudgetStore(this.db), createModel: assistantAccountModelFactory(this.config, { subscriptionTimeoutMs: 45_000 }),
      attemptTimeoutMs: 45_000, task: { pluginId: this.context.feature, id: this.context.taskId ?? translationTask.id, tier, reasoning: this.context.reasoning, locality: 'local-first' },
      scopeLocality: async () => {
        if (this.context.localOnly) return 'local-only';
        if (this.context.accountWidePrivate && !this.context.scopeId) {
          if (!this.context.accountId) throw new Error('Missing translation account scope');
          const restricted = await this.db.assistantProfileAiPolicy.findFirst({ where: {
            locality: 'local-only', botProfile: { whatsAppAccountId: this.context.accountId }
          }, select: { botProfileId: true } });
          if (restricted) return 'local-only';
        }
        return resolveAssistantScopeLocality(this.db, this.context.scopeId, this.context.accountId);
      }
    });
    const results: TranslationProviderResult[] = [];
    let batch: LanguagePackTranslationEntry[] = [];
    let prepared: ReturnType<typeof prepareTranslationBatch> | undefined;
    const send = async (item: ReturnType<typeof prepareTranslationBatch>) => {
      results.push(...await router.structured({ ...item.request, signal: this.context.signal }, eligible, item.parse));
    };
    for (const entry of input.entries) {
      const next = prepareTranslationBatch(source, target, [...batch, entry]);
      if (prepared && (next.tokens > contextSize || batch.length >= 24 || Buffer.byteLength(next.request.data) > 48_000)) {
        await send(prepared);
        batch = [entry];
        prepared = prepareTranslationBatch(source, target, batch);
      } else {
        batch.push(entry);
        prepared = next;
      }
    }
    if (prepared) await send(prepared);
    return results;
  }
}
