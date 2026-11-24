import { z } from 'zod';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import { BotSettingsService } from '../settings/botSettings';
import { throwIfAborted } from './cancellation';
import { ASSISTANT_WEB_SEARCH_API_KEY_SETTING } from './config';
import type { AssistantTool } from './tools';
import { jsonSchemaForZodObject } from './tools';

export const ASSISTANT_WEB_SEARCH_TOOL = 'assistant.web.search';
export const BRAVE_WEB_SEARCH_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const SEARCH_TIMEOUT_MS = 8_000;
const SEARCH_BODY_MAX_BYTES = 1_000_000;

const UNSAFE_QUERY = /\b(anti-detection|avoid detection|evade|ban evasion|bulk message|mass message|unsolicited|spam everyone|scrape|doxx|password list|credential dump|email addresses|e-mail addresses|phone numbers|dump contacts)\b/i;

const webSearchInputSchema = z.object({
  query: z.string().trim().min(1).max(300),
  site: z.string().trim().min(1).max(253).optional()
}).strict();

const webSearchHitSchema = z.object({
  title: z.string().min(1).max(200),
  url: z.string().url().max(2000),
  snippet: z.string().max(400)
}).strict();

const webSearchOutputSchema = z.object({
  status: z.enum(['ok', 'unavailable', 'refused', 'limited', 'failed']),
  query: z.string().max(400),
  results: z.array(webSearchHitSchema).max(8),
  note: z.string().max(300).optional()
}).strict();

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type WebSearchStatus = z.infer<typeof webSearchOutputSchema>['status'];

export interface AssistantWebSearchRequest {
  query: string;
  count: number;
  signal?: AbortSignal | undefined;
  appConfig: AppConfig;
}

export type AssistantWebSearchFn = (input: AssistantWebSearchRequest) => Promise<WebSearchHit[]>;

export class AssistantWebSearchError extends Error {
  constructor(readonly code: 'not_configured' | 'rejected' | 'failed') {
    super(code);
    this.name = 'AssistantWebSearchError';
  }
}

export function publicSearchSite(site: string): string | undefined {
  const host = site.trim().toLowerCase().replace(/\.+$/, '');
  if (!/^[a-z0-9.-]+$/.test(host) || !/[a-z]/.test(host)) return undefined;
  if (!host.includes('.') || host.includes('..') || host.startsWith('.') || host.startsWith('-') || host.endsWith('-')) return undefined;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return undefined;
  return host;
}

export function webSearchQueryRefused(query: string): boolean {
  return UNSAFE_QUERY.test(query);
}

export async function braveWebSearch(input: {
  query: string;
  count: number;
  apiKey: string;
  signal?: AbortSignal | undefined;
  endpoint?: string | undefined;
  fetchFn?: typeof fetch | undefined;
}): Promise<WebSearchHit[]> {
  const endpoint = input.endpoint?.trim() || BRAVE_WEB_SEARCH_ENDPOINT;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new AssistantWebSearchError('failed');
  }
  url.searchParams.set('q', input.query);
  url.searchParams.set('count', String(input.count));
  url.searchParams.set('result_filter', 'web');
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await (input.fetchFn ?? fetch)(url, {
      method: 'GET',
      // A redirect would carry the token to another host.
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': input.apiKey
      },
      signal
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    throw new AssistantWebSearchError('failed');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    logger.warn({ status: response.status }, 'Assistant web search failed');
    throw new AssistantWebSearchError(response.status === 401 || response.status === 403 ? 'rejected' : 'failed');
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > SEARCH_BODY_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new AssistantWebSearchError('failed');
  }
  const text = await response.text();
  if (text.length > SEARCH_BODY_MAX_BYTES) throw new AssistantWebSearchError('failed');
  try {
    return parseBraveWebResults(JSON.parse(text) as unknown, input.count);
  } catch (error) {
    if (error instanceof AssistantWebSearchError) throw error;
    throw new AssistantWebSearchError('failed');
  }
}

export function parseBraveWebResults(body: unknown, count: number): WebSearchHit[] {
  const results = body && typeof body === 'object' && !Array.isArray(body)
    && (body as { web?: { results?: unknown } }).web
    && Array.isArray((body as { web?: { results?: unknown } }).web?.results)
    ? (body as { web: { results: unknown[] } }).web.results
    : [];
  const hits: WebSearchHit[] = [];
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { title?: unknown; url?: unknown; description?: unknown };
    if (typeof record.url !== 'string') continue;
    let parsed: URL;
    try {
      parsed = new URL(record.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
    const url = parsed.toString();
    if (url.length > 2000) continue;
    const title = clip(typeof record.title === 'string' && record.title.trim() ? record.title : parsed.hostname, 200);
    const snippet = clip(typeof record.description === 'string' ? record.description : '', 400);
    hits.push({ title, url, snippet });
    if (hits.length >= count) break;
  }
  return hits;
}

export async function searchConfiguredWeb(input: AssistantWebSearchRequest & {
  settings?: Pick<BotSettingsService, 'getSecret'> | undefined;
  fetchFn?: typeof fetch | undefined;
  endpoint?: string | undefined;
}): Promise<WebSearchHit[]> {
  const settings = input.settings ?? new BotSettingsService();
  const apiKey = (await settings.getSecret(ASSISTANT_WEB_SEARCH_API_KEY_SETTING, input.appConfig))?.trim();
  if (!apiKey) throw new AssistantWebSearchError('not_configured');
  return braveWebSearch({
    query: input.query,
    count: input.count,
    apiKey,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    ...(input.endpoint ? { endpoint: input.endpoint } : {})
  });
}

export function createAssistantWebSearchTool(options: {
  maxResults: number;
  maxSearchesPerRun: number;
  search?: AssistantWebSearchFn | undefined;
}): AssistantTool<z.infer<typeof webSearchInputSchema>, z.infer<typeof webSearchOutputSchema>> {
  let used = 0;
  const search = options.search ?? searchConfiguredWeb;
  return {
    descriptor: {
      name: ASSISTANT_WEB_SEARCH_TOOL,
      description: 'Search the public web for current pages, products, or files. Returns titles, HTTPS links, and short snippets. It does not download files. Cite only the returned links.',
      inputSchema: jsonSchemaForZodObject({
        query: { type: 'string', minLength: 1, maxLength: 300 },
        site: { type: 'string', minLength: 1, maxLength: 253 }
      }, ['query']),
      outputSchema: jsonSchemaForZodObject({
        status: { type: 'string', enum: ['ok', 'unavailable', 'refused', 'limited', 'failed'] },
        query: { type: 'string' },
        results: { type: 'array' },
        note: { type: 'string' }
      }, ['status', 'query', 'results']),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: webSearchInputSchema,
    outputSchema: webSearchOutputSchema,
    async run(ctx, input) {
      throwIfAborted(ctx.signal);
      const site = input.site ? publicSearchSite(input.site) : undefined;
      if (input.site && !site) {
        return { content: outcome('refused', input.query, [], 'That site is not a public hostname.') };
      }
      const query = site && !/\bsite:/i.test(input.query) ? `${input.query} site:${site}` : input.query;
      if (webSearchQueryRefused(query)) {
        return { content: outcome('refused', query, [], 'That search is not allowed.') };
      }
      if (used >= options.maxSearchesPerRun) {
        return { content: outcome('limited', query, [], 'The search limit for this reply has been reached.') };
      }
      used += 1;
      try {
        const results = await search({
          query,
          count: options.maxResults,
          appConfig: ctx.appConfig,
          ...(ctx.signal ? { signal: ctx.signal } : {})
        });
        throwIfAborted(ctx.signal);
        return {
          content: outcome(
            'ok',
            query,
            results.slice(0, options.maxResults),
            results.length === 0 ? 'No public pages matched.' : undefined
          )
        };
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        if (error instanceof AssistantWebSearchError && error.code === 'not_configured') {
          return { content: outcome('unavailable', query, [], 'Web search is turned on for this chat, but no search key is configured.') };
        }
        if (error instanceof AssistantWebSearchError && error.code === 'rejected') {
          return { content: outcome('unavailable', query, [], 'The web search key was rejected.') };
        }
        return { content: outcome('failed', query, [], 'The search service did not answer.') };
      }
    }
  };
}

function outcome(
  status: WebSearchStatus,
  query: string,
  results: WebSearchHit[],
  note?: string
): z.infer<typeof webSearchOutputSchema> {
  const safeResults = results.flatMap((hit) => {
    const parsed = webSearchHitSchema.safeParse({
      title: clip(hit.title, 200),
      url: hit.url,
      snippet: clip(hit.snippet, 400)
    });
    return parsed.success ? [parsed.data] : [];
  }).slice(0, 8);
  return {
    status,
    query: clip(query, 400),
    results: safeResults,
    ...(note ? { note: clip(note, 300) } : {})
  };
}

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}
