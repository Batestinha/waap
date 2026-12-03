import { z } from 'zod';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import { BotSettingsService } from '../settings/botSettings';
import { throwIfAborted } from './cancellation';
import {
  ASSISTANT_WEB_SEARCH_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_ENDPOINT_SETTING,
  ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_PROVIDER_SETTING,
  ASSISTANT_WEB_SEARCH_PROVIDERS,
  ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING,
  ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING,
  type AssistantWebSearchProvider
} from './config';
import type { AssistantTool } from './tools';
import { jsonSchemaForZodObject } from './tools';

export const ASSISTANT_WEB_SEARCH_TOOL = 'assistant.web.search';
export const BRAVE_WEB_SEARCH_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
export const KEENABLE_WEB_SEARCH_ENDPOINT = 'https://api.keenable.ai/v1/search';
export const PARALLEL_WEB_SEARCH_ENDPOINT = 'https://api.parallel.ai/v1/search';
export const NIMBLE_WEB_SEARCH_ENDPOINT = 'https://sdk.nimbleway.com/v2/search';
export const LINKUP_WEB_SEARCH_ENDPOINT = 'https://api.linkup.so/v1/search';
export const EXA_WEB_SEARCH_ENDPOINT = 'https://api.exa.ai/search';
export const TAVILY_WEB_SEARCH_ENDPOINT = 'https://api.tavily.com/search';
export const DIFFBOT_WEB_SEARCH_ENDPOINT = 'https://llm.diffbot.com/api/v1/web_search';
export const SERPER_WEB_SEARCH_ENDPOINT = 'https://google.serper.dev/search';
const SEARXNG_SEARCH_PATH = '/search';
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

export interface WebSearchSettings {
  getSecret(key: string, config: AppConfig): Promise<string | undefined>;
  get?(key: string): Promise<{ value: unknown } | null>;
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

/**
 * Operator-configured search origin. Public hosts must be HTTPS. HTTP is
 * limited to loopback, private addresses, and single-label container names.
 * A path, query, or userinfo is rejected so the caller cannot aim the request
 * at an arbitrary URL.
 */
export function webSearchServiceOrigin(raw: string): URL | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return undefined;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return undefined;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.includes('..') || host.startsWith('.') || host.startsWith('-') || host.endsWith('-')) return undefined;
  const privateHost = isPrivateSearchHost(host);
  if (parsed.protocol === 'http:' && !privateHost) return undefined;
  if (parsed.protocol === 'https:' && !privateHost && !publicSearchSite(host)) return undefined;
  return new URL(`${parsed.protocol}//${parsed.host}`);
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
  // The token is sent only to the fixed Brave host, never to a test override
  // that a caller pointed somewhere else, and never through a redirect.
  if (url.protocol !== 'https:' || url.username || url.password || url.origin !== new URL(BRAVE_WEB_SEARCH_ENDPOINT).origin) {
    throw new AssistantWebSearchError('failed');
  }
  if (url.pathname !== '/res/v1/web/search') throw new AssistantWebSearchError('failed');
  url.search = '';
  url.searchParams.set('q', input.query);
  url.searchParams.set('count', String(input.count));
  url.searchParams.set('result_filter', 'web');
  const response = await searchFetch(url, {
    Accept: 'application/json',
    'X-Subscription-Token': input.apiKey
  }, input.signal, input.fetchFn);
  return parseBraveWebResults(await readSearchJson(response), input.count);
}

export function parseBraveWebResults(body: unknown, count: number): WebSearchHit[] {
  const results = body && typeof body === 'object' && !Array.isArray(body)
    && (body as { web?: { results?: unknown } }).web
    && Array.isArray((body as { web?: { results?: unknown } }).web?.results)
    ? (body as { web: { results: unknown[] } }).web.results
    : [];
  return collectHits(results, count, (item) => ({
    title: item.title,
    url: item.url,
    snippet: item.description
  }));
}

export async function searxngWebSearch(input: {
  query: string;
  count: number;
  origin: string;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
}): Promise<WebSearchHit[]> {
  const origin = webSearchServiceOrigin(input.origin);
  if (!origin) throw new AssistantWebSearchError('not_configured');
  const url = new URL(SEARXNG_SEARCH_PATH, origin);
  url.searchParams.set('q', input.query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('categories', 'general');
  const response = await searchFetch(url, { Accept: 'application/json' }, input.signal, input.fetchFn);
  return parseSearxngWebResults(await readSearchJson(response), input.count);
}

export function parseSearxngWebResults(body: unknown, count: number): WebSearchHit[] {
  const results = body && typeof body === 'object' && !Array.isArray(body)
    && Array.isArray((body as { results?: unknown }).results)
    ? (body as { results: unknown[] }).results
    : [];
  return collectHits(results, count, (item) => ({
    title: item.title,
    url: item.url,
    snippet: item.content
  }));
}

export interface FixedWebSearchInput {
  query: string;
  count: number;
  apiKey: string;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
}

interface FixedWebSearchProvider {
  endpoint: string;
  headers: (apiKey: string) => Record<string, string>;
  body?: (query: string, count: number) => unknown;
  query?: (url: URL, query: string, count: number) => void;
  results: (body: unknown) => unknown[];
  hit: (item: Record<string, unknown>) => { title: unknown; url: unknown; snippet: unknown };
}

const FIXED_WEB_SEARCH_ENDPOINTS = new Set<string>([
  KEENABLE_WEB_SEARCH_ENDPOINT,
  PARALLEL_WEB_SEARCH_ENDPOINT,
  NIMBLE_WEB_SEARCH_ENDPOINT,
  LINKUP_WEB_SEARCH_ENDPOINT,
  EXA_WEB_SEARCH_ENDPOINT,
  TAVILY_WEB_SEARCH_ENDPOINT,
  DIFFBOT_WEB_SEARCH_ENDPOINT,
  SERPER_WEB_SEARCH_ENDPOINT
]);

function jsonHeaders(apiKeyHeader: string, apiKey: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    [apiKeyHeader]: apiKey
  };
}

function bearerHeaders(apiKey: string, json = true): Record<string, string> {
  return {
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    Authorization: `Bearer ${apiKey}`
  };
}

const keenableSearch: FixedWebSearchProvider = {
  endpoint: KEENABLE_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => jsonHeaders('X-API-Key', apiKey),
  body: (query, count) => ({ query, max_results: count }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => ({ title: item.title, url: item.url, snippet: item.snippet })
};

const parallelSearch: FixedWebSearchProvider = {
  endpoint: PARALLEL_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => jsonHeaders('x-api-key', apiKey),
  // max_results is nested. max_chars_total asks for short excerpts, not page text.
  body: (query, count) => ({
    search_queries: [query],
    max_chars_total: count * 400,
    advanced_settings: { max_results: count }
  }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => ({ title: item.title, url: item.url, snippet: textList(item.excerpts) })
};

const nimbleSearch: FixedWebSearchProvider = {
  endpoint: NIMBLE_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => bearerHeaders(apiKey),
  body: (query, count) => ({ query, max_results: count, search_depth: 'lite' }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => ({ title: item.title, url: item.url, snippet: item.description })
};

const linkupSearch: FixedWebSearchProvider = {
  endpoint: LINKUP_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => bearerHeaders(apiKey),
  body: (query, count) => ({ q: query, depth: 'fast', outputType: 'searchResults', maxResults: count }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => item.type === 'image'
    ? { title: '', url: undefined, snippet: '' }
    : { title: item.name, url: item.url, snippet: item.content }
};

const exaSearch: FixedWebSearchProvider = {
  endpoint: EXA_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => jsonHeaders('x-api-key', apiKey),
  // highlights stay short. contents.text would request the page.
  body: (query, count) => ({
    query,
    numResults: count,
    contents: { highlights: { maxCharacters: 400 } }
  }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => ({ title: item.title, url: item.url, snippet: textList(item.highlights) })
};

const tavilySearch: FixedWebSearchProvider = {
  endpoint: TAVILY_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => bearerHeaders(apiKey),
  body: (query, count) => ({
    query,
    search_depth: 'basic',
    include_answer: false,
    max_results: count
  }),
  results: (body) => arrayField(body, 'results'),
  hit: (item) => ({ title: item.title, url: item.url, snippet: item.content })
};

const diffbotSearch: FixedWebSearchProvider = {
  endpoint: DIFFBOT_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => bearerHeaders(apiKey, false),
  // llm.diffbot.com only. api.diffbot.com puts the token in the query string.
  query: (url, query, count) => {
    url.searchParams.set('text', query);
    url.searchParams.set('size', String(count));
  },
  results: (body) => arrayField(body, 'search_results'),
  hit: (item) => ({ title: item.title, url: item.pageUrl, snippet: item.content })
};

const serperSearch: FixedWebSearchProvider = {
  endpoint: SERPER_WEB_SEARCH_ENDPOINT,
  headers: (apiKey) => jsonHeaders('X-API-KEY', apiKey),
  body: (query, count) => ({ q: query, num: count }),
  results: (body) => arrayField(body, 'organic'),
  hit: (item) => ({ title: item.title, url: item.link, snippet: item.snippet })
};

export function keenableWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(keenableSearch, input);
}

export function parallelWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(parallelSearch, input);
}

export function nimbleWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(nimbleSearch, input);
}

export function linkupWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(linkupSearch, input);
}

export function exaWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(exaSearch, input);
}

export function tavilyWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(tavilySearch, input);
}

export function diffbotWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(diffbotSearch, input);
}

export function serperWebSearch(input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  return runFixedWebSearch(serperSearch, input);
}

export const fixedWebSearchProviders = [
  { provider: 'keenable', endpoint: KEENABLE_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING, search: keenableWebSearch },
  { provider: 'diffbot', endpoint: DIFFBOT_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING, search: diffbotWebSearch },
  { provider: 'parallel', endpoint: PARALLEL_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING, search: parallelWebSearch },
  { provider: 'nimble', endpoint: NIMBLE_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING, search: nimbleWebSearch },
  { provider: 'linkup', endpoint: LINKUP_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING, search: linkupWebSearch },
  { provider: 'exa', endpoint: EXA_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING, search: exaWebSearch },
  { provider: 'tavily', endpoint: TAVILY_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING, search: tavilyWebSearch },
  { provider: 'serper', endpoint: SERPER_WEB_SEARCH_ENDPOINT, setting: ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING, search: serperWebSearch }
] as const;

const keyedWebSearch: Partial<Record<AssistantWebSearchProvider, {
  setting: string;
  search: (input: FixedWebSearchInput) => Promise<WebSearchHit[]>;
}>> = {
  brave: { setting: ASSISTANT_WEB_SEARCH_API_KEY_SETTING, search: braveWebSearch },
  keenable: { setting: ASSISTANT_WEB_SEARCH_KEENABLE_API_KEY_SETTING, search: keenableWebSearch },
  diffbot: { setting: ASSISTANT_WEB_SEARCH_DIFFBOT_API_KEY_SETTING, search: diffbotWebSearch },
  parallel: { setting: ASSISTANT_WEB_SEARCH_PARALLEL_API_KEY_SETTING, search: parallelWebSearch },
  nimble: { setting: ASSISTANT_WEB_SEARCH_NIMBLE_API_KEY_SETTING, search: nimbleWebSearch },
  linkup: { setting: ASSISTANT_WEB_SEARCH_LINKUP_API_KEY_SETTING, search: linkupWebSearch },
  exa: { setting: ASSISTANT_WEB_SEARCH_EXA_API_KEY_SETTING, search: exaWebSearch },
  tavily: { setting: ASSISTANT_WEB_SEARCH_TAVILY_API_KEY_SETTING, search: tavilyWebSearch },
  serper: { setting: ASSISTANT_WEB_SEARCH_SERPER_API_KEY_SETTING, search: serperWebSearch }
};

export async function searchConfiguredWeb(input: AssistantWebSearchRequest & {
  settings?: WebSearchSettings | undefined;
  fetchFn?: typeof fetch | undefined;
}): Promise<WebSearchHit[]> {
  const settings = input.settings ?? new BotSettingsService();
  const configured = await configuredProvider(settings);
  const defaultOrigin = input.appConfig.WABP_DEFAULT_SEARXNG_URL;
  // An existing Brave key also represents an implicit selection on older installs.
  const legacyBraveKey = !configured && defaultOrigin
    ? (await settings.getSecret(ASSISTANT_WEB_SEARCH_API_KEY_SETTING, input.appConfig))?.trim()
    : undefined;
  const provider = configured ?? (defaultOrigin && !legacyBraveKey ? 'searxng' : 'brave');
  if (provider === 'searxng') {
    const origin = (await settingString(settings, ASSISTANT_WEB_SEARCH_ENDPOINT_SETTING)) ?? defaultOrigin;
    if (!origin) throw new AssistantWebSearchError('not_configured');
    return searxngWebSearch({
      query: input.query,
      count: input.count,
      origin,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {})
    });
  }
  const keyed = keyedWebSearch[provider];
  if (!keyed) throw new AssistantWebSearchError('not_configured');
  const apiKey = legacyBraveKey || (await settings.getSecret(keyed.setting, input.appConfig))?.trim();
  if (!apiKey) throw new AssistantWebSearchError('not_configured');
  return keyed.search({
    query: input.query,
    count: input.count,
    apiKey,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {})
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
          return { content: outcome('unavailable', query, [], 'Web search is turned on for this chat, but no search service is configured.') };
        }
        if (error instanceof AssistantWebSearchError && error.code === 'rejected') {
          return { content: outcome('unavailable', query, [], 'The search service rejected the request.') };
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

async function configuredProvider(settings: WebSearchSettings): Promise<AssistantWebSearchProvider | undefined> {
  const value = await settingString(settings, ASSISTANT_WEB_SEARCH_PROVIDER_SETTING);
  if (!value) return undefined;
  if ((ASSISTANT_WEB_SEARCH_PROVIDERS as readonly string[]).includes(value)) return value as AssistantWebSearchProvider;
  throw new AssistantWebSearchError('not_configured');
}

async function settingString(settings: WebSearchSettings, key: string): Promise<string | undefined> {
  const row = await settings.get?.(key);
  return typeof row?.value === 'string' && row.value.trim() ? row.value.trim() : undefined;
}

function openFixedSearchUrl(expected: string): URL {
  if (!FIXED_WEB_SEARCH_ENDPOINTS.has(expected)) throw new AssistantWebSearchError('failed');
  let fixed: URL;
  try {
    fixed = new URL(expected);
  } catch {
    throw new AssistantWebSearchError('failed');
  }
  if (fixed.protocol !== 'https:' || fixed.username || fixed.password || fixed.search || fixed.hash) {
    throw new AssistantWebSearchError('failed');
  }
  if (`${fixed.origin}${fixed.pathname}` !== expected) throw new AssistantWebSearchError('failed');
  return new URL(expected);
}

async function runFixedWebSearch(provider: FixedWebSearchProvider, input: FixedWebSearchInput): Promise<WebSearchHit[]> {
  const url = openFixedSearchUrl(provider.endpoint);
  const body = provider.body ? JSON.stringify(provider.body(input.query, input.count)) : undefined;
  provider.query?.(url, input.query, input.count);
  // The key is attached only after the fixed origin and path check.
  const headers = provider.headers(input.apiKey);
  const response = await searchFetch(url, headers, input.signal, input.fetchFn, body);
  return collectHits(provider.results(await readSearchJson(response)), input.count, provider.hit);
}

async function searchFetch(
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch | undefined,
  body?: string
): Promise<Response> {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await (fetchFn ?? fetch)(url, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers,
      signal: combined,
      ...(body === undefined ? {} : { body })
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new AssistantWebSearchError('failed');
  }
}

async function readSearchJson(response: Response): Promise<unknown> {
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
    return JSON.parse(text) as unknown;
  } catch {
    throw new AssistantWebSearchError('failed');
  }
}

function arrayField(body: unknown, key: string): unknown[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const value = (body as Record<string, unknown>)[key];
  return Array.isArray(value) ? value : [];
}

function textList(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter((item): item is string => typeof item === 'string').join(' ');
}

function collectHits(
  results: unknown[],
  count: number,
  fields: (item: Record<string, unknown>) => { title: unknown; url: unknown; snippet: unknown }
): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const record = fields(item as Record<string, unknown>);
    const hit = publicWebHit(record.title, record.url, record.snippet);
    if (!hit) continue;
    hits.push(hit);
    if (hits.length >= count) break;
  }
  return hits;
}

function publicWebHit(title: unknown, rawUrl: unknown, snippet: unknown): WebSearchHit | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return undefined;
  const url = parsed.toString();
  if (url.length > 2000) return undefined;
  const text = typeof title === 'string' ? title.replace(/<[^>]*>/g, '') : '';
  const detail = typeof snippet === 'string' ? snippet.replace(/<[^>]*>/g, '') : '';
  return {
    title: clip(text.trim() ? text : parsed.hostname, 200),
    url,
    snippet: clip(detail, 400)
  };
}

function isPrivateSearchHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1') return true;
  const ipv4 = ipv4Parts(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === undefined || b === undefined) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }
  if (/^(fc|fd)[0-9a-f]{0,2}:/i.test(host)) return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) && /[a-z]/.test(host);
}

function ipv4Parts(host: string): number[] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined;
  const parts = host.split('.').map((part) => Number(part));
  return parts.every((part) => part <= 255) ? parts : undefined;
}

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}
