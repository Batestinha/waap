import { describe, expect, it, vi } from 'vitest';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { coreAssistantWebSearchOptions, createCoreAssistantTools } from '../src/platform/nlAssistant/coreTools';
import { pluginControlCoverageIssues } from '../src/platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { pluginPackageModuleManifest } from '../src/platform/operatorConsole/pluginPackagePages';
import { pluginSettingsSections } from '../src/platform/operatorConsole/pluginSettingsLayout';
import { pluginOperatorConsoleMetadataSchema } from '../src/platform/pluginRuntime/manager/pluginOperatorConsoleMetadata';
import type { PluginSettingsSection } from '../packages/plugin-sdk/src/controls-types';
import { assistantManifest } from '../.cache/official-plugin-tests/legacy-assistant/manifest';
import { assistantDeveloperPrompt } from '../src/platform/nlAssistant/model';
import type { AssistantToolContext, AssistantToolDescriptor } from '../src/platform/nlAssistant/tools';
import {
  ASSISTANT_WEB_SEARCH_TOOL,
  AssistantWebSearchError,
  braveWebSearch,
  createAssistantWebSearchTool,
  diffbotWebSearch,
  exaWebSearch,
  keenableWebSearch,
  linkupWebSearch,
  nimbleWebSearch,
  parallelWebSearch,
  parseBraveWebResults,
  parseSearxngWebResults,
  searchConfiguredWeb,
  searxngWebSearch,
  serperWebSearch,
  tavilyWebSearch,
  webSearchServiceOrigin,
  type FixedWebSearchInput
} from '../src/platform/nlAssistant/webSearch';
import { nlAssistantControls } from '../.cache/official-plugin-tests/legacy-assistant/controls';

const toolDescriptor = (name: string): AssistantToolDescriptor => ({
  name,
  description: name,
  inputSchema: {},
  outputSchema: {},
  mutation: 'none',
  dangerous: false,
  approval: 'never'
});

describe('assistant web search', () => {
  it('stays off until a scope enables it and keeps the key out of scope config', () => {
    const config = parseAssistantConfig({ model: { provider: 'openai', endpoint: '' } });
    expect(config.web).toEqual({ enabled: false, maxResults: 5, maxSearchesPerRun: 2 });
    expect(createCoreAssistantTools(coreAssistantWebSearchOptions(config)).some((tool) => tool.descriptor.name === ASSISTANT_WEB_SEARCH_TOOL)).toBe(false);
    expect(() => parseAssistantConfig({ web: { maxResults: 9 } })).toThrow();

    const enabled = parseAssistantConfig({ web: { enabled: true, maxResults: 3, maxSearchesPerRun: 1 } });
    expect(createCoreAssistantTools(coreAssistantWebSearchOptions(enabled)).some((tool) => tool.descriptor.name === ASSISTANT_WEB_SEARCH_TOOL)).toBe(true);

    const key = nlAssistantControls.find((control) => control.id === 'plugin.official.nl-assistant.web.apiKey');
    const provider = nlAssistantControls.find((control) => control.id === 'plugin.official.nl-assistant.web.provider');
    const endpoint = nlAssistantControls.find((control) => control.id === 'plugin.official.nl-assistant.web.endpoint');
    expect(key?.storage).toEqual({ kind: 'bot-setting', key: 'assistant.webSearch.braveApiKey' });
    expect(provider?.storage).toEqual({ kind: 'bot-setting', key: 'assistant.webSearch.provider' });
    expect(provider?.defaultValue).toBeUndefined();
    expect(provider?.schema).toEqual({
      type: 'enum',
      enum: [
        { value: 'brave', label: 'Brave' },
        { value: 'searxng', label: 'SearXNG' },
        { value: 'keenable', label: 'Keenable' },
        { value: 'diffbot', label: 'Diffbot' },
        { value: 'parallel', label: 'Parallel' },
        { value: 'nimble', label: 'Nimble' },
        { value: 'linkup', label: 'Linkup' },
        { value: 'exa', label: 'Exa' },
        { value: 'tavily', label: 'Tavily' },
        { value: 'serper', label: 'Serper' }
      ]
    });
    expect(endpoint?.storage).toEqual({ kind: 'bot-setting', key: 'assistant.webSearch.endpoint' });
    for (const [id, storageKey, order, service] of [
      ['keenable', 'assistant.webSearch.apiKey.keenable', 151, 'Keenable'],
      ['diffbot', 'assistant.webSearch.apiKey.diffbot', 152, 'Diffbot'],
      ['parallel', 'assistant.webSearch.apiKey.parallel', 153, 'Parallel'],
      ['nimble', 'assistant.webSearch.apiKey.nimble', 154, 'Nimble'],
      ['linkup', 'assistant.webSearch.apiKey.linkup', 155, 'Linkup'],
      ['exa', 'assistant.webSearch.apiKey.exa', 156, 'Exa'],
      ['tavily', 'assistant.webSearch.apiKey.tavily', 157, 'Tavily'],
      ['serper', 'assistant.webSearch.apiKey.serper', 158, 'Serper']
    ] as const) {
      const control = nlAssistantControls.find((item) => item.id === `plugin.official.nl-assistant.web.apiKey.${id}`);
      expect(control?.storage).toEqual({ kind: 'bot-setting', key: storageKey });
      expect(control?.order).toBe(order);
      expect(control?.plane).toBe('plugin-profile-config');
      expect(control?.section).toBe('Web search');
      expect(control?.visibility).toBe('bot_admin');
      expect(control?.auditAction).toBe('operator_console.bot_setting.update');
      expect(control?.schema).toEqual({ type: 'secret', min: 1 });
      expect(control?.sensitivity).toEqual({ sensitive: true, redact: 'configured-state' });
      expect(control?.ui.widget).toBe('secret');
      expect(control?.ui.helpText).toContain('The field stays blank');
      expect(control?.ui.helpText).toContain('A new token replaces the stored one');
      expect(control?.ui.helpText).toContain(`The token is sent only to ${service}`);
    }
    expect(assistantManifest.assistant?.limitations).toContain(
      'Web search is off until the scope enables it and the bot has the chosen service configured. Keyed services need their own key. SearXNG needs its own address. It returns links and snippets and does not download files.'
    );
    expect(() => parseAssistantConfig({ web: { provider: 'keenable' } })).toThrow();
    expect(key?.section).toBe('Web search');
    expect(provider?.section).toBe('Web search');
    expect(key?.sensitivity).toEqual({ sensitive: true, redact: 'configured-state' });
    expect(provider?.sensitivity).toEqual({ sensitive: false, redact: 'none' });
    expect(nlAssistantControls.filter((control) => control.storage.kind === 'plugin-profile-config' && control.storage.path.startsWith('web.'))
      .map((control) => control.storage.kind === 'plugin-profile-config' ? control.storage.path : '')).toEqual([
      'web.enabled',
      'web.maxResults',
      'web.maxSearchesPerRun'
    ]);
    expect(pluginControlCoverageIssues({
      plugins: [{ manifest: assistantManifest } as never],
      controls: nlAssistantControls,
      internalPaths: [{ pluginId: assistantManifest.pluginId, path: 'requireConfirmation', reason: 'Legacy fixture field' }]
    })).toEqual([]);
  });

  it('splits the settings page into the same kind of sections other plugins use', () => {
    const scopeControls = nlAssistantControls.filter((control) => control.storage.kind === 'plugin-profile-config'
      || control.id === 'plugin.official.nl-assistant.personality');
    const page = pluginPackageModuleManifest({
      pluginId: 'official.nl-assistant',
      pluginName: 'AI Assistant',
      pluginDescription: 'Assistant settings',
      operatorConsole: pluginOperatorConsoleMetadataSchema.parse({}),
      bundledControls: scopeControls
    })!;
    const declared = page.pages[0]!.rendererOptions!.settingsSections as PluginSettingsSection[];
    // The editor appends bot-wide controls, such as the search service, onto the matching section.
    const sections = pluginSettingsSections(nlAssistantControls, declared);
    expect(sections.map((section) => ({ id: section.id, title: section.title }))).toEqual([
      { id: 'general', title: 'General' },
      { id: 'personality', title: 'Personality' },
      { id: 'replies', title: 'Replies' },
      { id: 'model', title: 'Model' },
      { id: 'context', title: 'Context' },
      { id: 'web-search', title: 'Web search' },
      { id: 'quota', title: 'Quota' }
    ]);
    expect(sections.map((section) => [section.id, section.controlIds])).toEqual([
      ['general', [
        'plugin.official.nl-assistant.enabled',
        'plugin.official.nl-assistant.personalMessages',
        'plugin.official.nl-assistant.respondToMentions',
        'plugin.official.nl-assistant.allowCommandExecution',
        'plugin.official.nl-assistant.access.allowScopeMemberMentions',
        'plugin.official.nl-assistant.audit.storeQuestionText'
      ]],
      ['personality', [
        'plugin.official.nl-assistant.personality',
        ...['tone', 'warmth', 'enthusiasm', 'emoji', 'visuals', 'headings', 'lists']
          .map(field => 'plugin.official.nl-assistant.replyStyle.' + field)
      ]],
      ['replies', [
        'plugin.official.nl-assistant.acknowledgement.enabled',
        'plugin.official.nl-assistant.acknowledgement.delaySeconds',
        'plugin.official.nl-assistant.acknowledgement.text',
        'plugin.official.nl-assistant.acknowledgement.texts',
        'plugin.official.nl-assistant.failure.text'
      ]],
      ['model', [
        'plugin.official.nl-assistant.model.provider',
        'plugin.official.nl-assistant.model.reasoningEffort',
        'plugin.official.nl-assistant.model.turnTimeoutSeconds',
        'plugin.official.nl-assistant.maxQuestionLength',
        'plugin.official.nl-assistant.maxWorkflowTurns'
      ]],
      ['context', [
        'plugin.official.nl-assistant.ambientContext.enabled',
        'plugin.official.nl-assistant.ambientContext.maxMessages',
        'plugin.official.nl-assistant.ambientContext.maxMessageCharacters'
      ]],
      ['web-search', [
        'plugin.official.nl-assistant.web.enabled',
        'plugin.official.nl-assistant.web.maxResults',
        'plugin.official.nl-assistant.web.maxSearchesPerRun',
        'plugin.official.nl-assistant.web.provider',
        'plugin.official.nl-assistant.web.endpoint',
        'plugin.official.nl-assistant.web.apiKey',
        'plugin.official.nl-assistant.web.apiKey.keenable',
        'plugin.official.nl-assistant.web.apiKey.diffbot',
        'plugin.official.nl-assistant.web.apiKey.parallel',
        'plugin.official.nl-assistant.web.apiKey.nimble',
        'plugin.official.nl-assistant.web.apiKey.linkup',
        'plugin.official.nl-assistant.web.apiKey.exa',
        'plugin.official.nl-assistant.web.apiKey.tavily',
        'plugin.official.nl-assistant.web.apiKey.serper'
      ]],
      ['quota', [
        'plugin.official.nl-assistant.quota.enabled',
        'plugin.official.nl-assistant.quota.mode',
        'plugin.official.nl-assistant.quota.accountDailyLimit',
        'plugin.official.nl-assistant.quota.accountMonthlyLimit',
        'plugin.official.nl-assistant.quota.scopeDailyLimit'
      ]]
    ]);
  });

  it('tells the model to name a change it asks the requester to accept', () => {
    const prompt = assistantDeveloperPrompt({ question: 'create a poll', context: {} as never, tools: [], history: [] });
    expect(prompt).toContain('When a question asks the requester to accept a change, name the change in that question');
  });

  it('tells the model to cite search results only when the tool is available', () => {
    const without = assistantDeveloperPrompt({
      question: 'find an stl',
      context: {} as never,
      tools: [],
      history: []
    });
    expect(without).not.toContain('assistant.web.search');
    const withSearch = assistantDeveloperPrompt({
      question: 'find an stl',
      context: {} as never,
      tools: [toolDescriptor(ASSISTANT_WEB_SEARCH_TOOL)],
      history: []
    });
    expect(withSearch).toContain('call assistant.web.search before answering');
    expect(withSearch).toContain('Do not invent links');
    const help = assistantDeveloperPrompt({
      question: 'help',
      context: { mode: 'help' } as never,
      tools: [toolDescriptor(ASSISTANT_WEB_SEARCH_TOOL)],
      history: []
    });
    expect(help).not.toContain('assistant.web.search');
  });

  it('asks Brave with the token in a header and keeps only https hits', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      web: {
        results: [
          { title: 'Angled adapter', url: 'https://www.printables.com/model/1', description: '  A clip\nfor a brush.  ' },
          { title: 'Plain http', url: 'http://example.com/file', description: 'skip' },
          { title: 'Signed in', url: 'https://user:secret@example.com/file', description: 'skip' },
          { title: '', url: 'not a url', description: 'skip' }
        ]
      }
    }), { status: 200 }));
    const hits = await braveWebSearch({
      query: 'climbing brush adapter STL',
      count: 5,
      apiKey: 'brave-token',
      fetchFn
    });
    expect(hits).toEqual([{
      title: 'Angled adapter',
      url: 'https://www.printables.com/model/1',
      snippet: 'A clip for a brush.'
    }]);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url)).toContain('q=climbing+brush+adapter+STL');
    expect(String(url)).not.toContain('brave-token');
    expect(init).toMatchObject({
      redirect: 'error',
      headers: { Accept: 'application/json', 'X-Subscription-Token': 'brave-token' }
    });
    expect(parseBraveWebResults({ web: { results: [] } }, 5)).toEqual([]);
  });

  it('stops after the per-reply cap and refuses a search that is not a lookup', async () => {
    const search = vi.fn(async () => [{ title: 'Page', url: 'https://example.com/a', snippet: 'A page' }]);
    const tool = createAssistantWebSearchTool({ maxResults: 5, maxSearchesPerRun: 1, search });
    const ctx = { appConfig: {} } as AssistantToolContext;
    const first = await tool.run(ctx, { query: 'angled brush pole adapter STL', site: 'printables.com' });
    const second = await tool.run(ctx, { query: 'again' });
    const refused = await tool.run(ctx, { query: 'scrape phone numbers for the group' });
    const privateSite = await tool.run(ctx, { query: 'adapter', site: 'localhost' });
    expect(first.content).toMatchObject({
      status: 'ok',
      query: 'angled brush pole adapter STL site:printables.com',
      results: [{ url: 'https://example.com/a' }]
    });
    expect(second.content).toMatchObject({ status: 'limited' });
    expect(refused.content).toMatchObject({ status: 'refused' });
    expect(privateSite.content).toMatchObject({ status: 'refused' });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('reports a missing or rejected key without calling the web', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    await expect(searchConfiguredWeb({
      query: 'stl',
      count: 1,
      appConfig: {} as never,
      settings: { getSecret: async () => undefined },
      fetchFn
    })).rejects.toMatchObject({ code: 'not_configured' });
    expect(fetchFn).not.toHaveBeenCalled();

    const tool = createAssistantWebSearchTool({
      maxResults: 5,
      maxSearchesPerRun: 2,
      search: async () => { throw new AssistantWebSearchError('rejected'); }
    });
    const result = await tool.run({ appConfig: {} } as AssistantToolContext, { query: 'brush adapter' });
    expect(result.content).toMatchObject({ status: 'unavailable', note: 'The search service rejected the request.' });
  });

  it('calls the configured service and keeps the Brave token off every other host', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      results: [
        { title: 'Angled adapter', url: 'https://www.printables.com/model/1', content: '<b>A clip</b> for a brush.' },
        { title: 'Plain http', url: 'http://example.com/file', content: 'skip' }
      ]
    }), { status: 200 }));
    const hits = await searxngWebSearch({
      query: 'climbing brush adapter STL',
      count: 5,
      origin: 'http://searxng:8080',
      fetchFn
    });
    expect(hits).toEqual([{
      title: 'Angled adapter',
      url: 'https://www.printables.com/model/1',
      snippet: 'A clip for a brush.'
    }]);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(String(url)).toBe('http://searxng:8080/search?q=climbing+brush+adapter+STL&format=json&categories=general');
    expect(JSON.stringify(init?.headers)).not.toContain('X-Subscription-Token');
    expect(parseSearxngWebResults({ results: [] }, 5)).toEqual([]);
    expect(webSearchServiceOrigin('http://example.com')).toBeUndefined();
    expect(webSearchServiceOrigin('http://169.254.169.254')).toBeUndefined();
    expect(webSearchServiceOrigin('https://search.example.com/search')).toBeUndefined();
    expect(webSearchServiceOrigin('https://search.example.com')?.origin).toBe('https://search.example.com');

    const braveFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }));
    await searchConfiguredWeb({
      query: 'stl',
      count: 1,
      appConfig: {} as never,
      fetchFn: braveFetch,
      settings: {
        getSecret: async () => 'brave-token',
        get: async (key) => key.endsWith('endpoint') ? { value: 'http://searxng:8080' } : null
      }
    });
    expect(String(braveFetch.mock.calls[0]?.[0])).toContain('https://api.search.brave.com/res/v1/web/search');
    expect(braveFetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { 'X-Subscription-Token': 'brave-token' }
    });

    const blocked = vi.fn<typeof fetch>();
    await expect(searchConfiguredWeb({
      query: 'stl',
      count: 1,
      appConfig: {} as never,
      fetchFn: blocked,
      settings: {
        getSecret: async () => 'brave-token',
        get: async (key) => key.endsWith('provider') ? { value: 'searxng' } : { value: 'http://example.com' }
      }
    })).rejects.toMatchObject({ code: 'not_configured' });
    expect(blocked).not.toHaveBeenCalled();

    const secretReads: string[] = [];
    const searxFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    await searchConfiguredWeb({
      query: 'stl',
      count: 1,
      appConfig: {} as never,
      fetchFn: searxFetch,
      settings: {
        get: async (key) => key.endsWith('provider') ? { value: 'searxng' } : { value: 'http://searxng:8080' },
        getSecret: async (key) => {
          secretReads.push(key);
          return 'brave-token';
        }
      }
    });
    expect(secretReads).toEqual([]);
    expect(String(searxFetch.mock.calls[0]?.[0])).toBe('http://searxng:8080/search?q=stl&format=json&categories=general');
    expect(JSON.stringify(searxFetch.mock.calls[0]?.[1])).not.toContain('brave-token');
    expect(JSON.stringify(searxFetch.mock.calls[0]?.[1])).not.toContain('X-Subscription-Token');
  });

  it('uses the bundled search address and honors stored providers and endpoints', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ results: [], web: { results: [] } }), { status: 200 }));
    const search = (entries: Record<string, string>, braveKey?: string) => searchConfiguredWeb({
      query: 'Lisbon walking routes',
      count: 1,
      appConfig: { WABP_DEFAULT_SEARXNG_URL: 'http://wabp-bundled-searxng:8080' } as never,
      settings: {
        get: async key => Object.hasOwn(entries, key) ? { value: entries[key] } : null,
        getSecret: async () => braveKey
      },
      fetchFn
    });

    await search({});
    expect(fetchFn.mock.lastCall?.[0]).toMatchObject({ origin: 'http://wabp-bundled-searxng:8080', pathname: '/search' });
    await search({ 'assistant.webSearch.provider': 'searxng', 'assistant.webSearch.endpoint': 'https://search.example.org' });
    expect(fetchFn.mock.lastCall?.[0]).toMatchObject({ origin: 'https://search.example.org', pathname: '/search' });
    await search({}, 'saved-brave-key');
    expect(fetchFn.mock.lastCall?.[0]).toMatchObject({ origin: 'https://api.search.brave.com' });
    await search({ 'assistant.webSearch.provider': 'brave' }, 'saved-brave-key');
    expect(fetchFn.mock.lastCall?.[0]).toMatchObject({ origin: 'https://api.search.brave.com' });
  });

  it('calls only the fixed URL for each keyed service and drops unsafe result URLs', async () => {
    const query = 'climbing brush adapter STL';
    const expected = [{
      title: 'Angled adapter',
      url: 'https://www.printables.com/model/1',
      snippet: 'A clip for a brush.'
    }];
    const cases: Array<{
      provider: string;
      endpoint: string;
      token: string;
      search: (input: FixedWebSearchInput) => Promise<typeof expected>;
      headers: Record<string, string>;
      body?: unknown;
      response: unknown;
    }> = [
      {
        provider: 'keenable',
        endpoint: 'https://api.keenable.ai/v1/search',
        token: 'keenable-token',
        search: keenableWebSearch,
        headers: { 'X-API-Key': 'keenable-token' },
        body: { query, max_results: 5 },
        response: {
          results: [
            { title: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', snippet: '  A clip\nfor a brush.  ' },
            { title: 'Plain http', url: 'http://example.com/file', snippet: 'skip' },
            { title: 'Signed in', url: 'https://user:secret@example.com/file', snippet: 'skip' }
          ]
        }
      },
      {
        provider: 'parallel',
        endpoint: 'https://api.parallel.ai/v1/search',
        token: 'parallel-token',
        search: parallelWebSearch,
        headers: { 'x-api-key': 'parallel-token' },
        body: {
          search_queries: [query],
          max_chars_total: 2000,
          advanced_settings: { max_results: 5 }
        },
        response: {
          results: [
            { title: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', excerpts: ['  A clip', 'for a brush.  '] },
            { title: 'Plain http', url: 'http://example.com/file', excerpts: ['skip'] },
            { title: 'Signed in', url: 'https://user:secret@example.com/file', excerpts: ['skip'] }
          ]
        }
      },
      {
        provider: 'nimble',
        endpoint: 'https://sdk.nimbleway.com/v2/search',
        token: 'nimble-token',
        search: nimbleWebSearch,
        headers: { Authorization: 'Bearer nimble-token' },
        body: { query, max_results: 5, search_depth: 'lite' },
        response: {
          results: [
            { title: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', description: '  A clip\nfor a brush.  ' },
            { title: 'Plain http', url: 'http://example.com/file', description: 'skip' },
            { title: 'Signed in', url: 'https://user:secret@example.com/file', description: 'skip' }
          ]
        }
      },
      {
        provider: 'linkup',
        endpoint: 'https://api.linkup.so/v1/search',
        token: 'linkup-token',
        search: linkupWebSearch,
        headers: { Authorization: 'Bearer linkup-token' },
        body: { q: query, depth: 'fast', outputType: 'searchResults', maxResults: 5 },
        response: {
          results: [
            { type: 'text', name: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', content: '  A clip\nfor a brush.  ' },
            { type: 'text', name: 'Plain http', url: 'http://example.com/file', content: 'skip' },
            { type: 'text', name: 'Signed in', url: 'https://user:secret@example.com/file', content: 'skip' },
            { type: 'image', name: 'Picture', url: 'https://www.printables.com/model/image.png' }
          ]
        }
      },
      {
        provider: 'exa',
        endpoint: 'https://api.exa.ai/search',
        token: 'exa-token',
        search: exaWebSearch,
        headers: { 'x-api-key': 'exa-token' },
        body: { query, numResults: 5, contents: { highlights: { maxCharacters: 400 } } },
        response: {
          results: [
            { title: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', highlights: ['  A clip', 'for a brush.  '] },
            { title: 'Plain http', url: 'http://example.com/file', highlights: ['skip'] },
            { title: 'Signed in', url: 'https://user:secret@example.com/file', highlights: ['skip'] }
          ]
        }
      },
      {
        provider: 'tavily',
        endpoint: 'https://api.tavily.com/search',
        token: 'tavily-token',
        search: tavilyWebSearch,
        headers: { Authorization: 'Bearer tavily-token' },
        body: { query, search_depth: 'basic', include_answer: false, max_results: 5 },
        response: {
          results: [
            { title: 'Angled <b>adapter</b>', url: 'https://www.printables.com/model/1', content: '  A clip\nfor a brush.  ' },
            { title: 'Plain http', url: 'http://example.com/file', content: 'skip' },
            { title: 'Signed in', url: 'https://user:secret@example.com/file', content: 'skip' }
          ]
        }
      },
      {
        provider: 'diffbot',
        endpoint: 'https://llm.diffbot.com/api/v1/web_search',
        token: 'diffbot-token',
        search: diffbotWebSearch,
        headers: { Authorization: 'Bearer diffbot-token' },
        response: {
          search_results: [
            { title: 'Angled <b>adapter</b>', pageUrl: 'https://www.printables.com/model/1', content: '  A clip\nfor a brush.  ' },
            { title: 'Plain http', pageUrl: 'http://example.com/file', content: 'skip' },
            { title: 'Signed in', pageUrl: 'https://user:secret@example.com/file', content: 'skip' }
          ]
        }
      },
      {
        provider: 'serper',
        endpoint: 'https://google.serper.dev/search',
        token: 'serper-token',
        search: serperWebSearch,
        headers: { 'X-API-KEY': 'serper-token' },
        body: { q: query, num: 5 },
        response: {
          organic: [
            { title: 'Angled <b>adapter</b>', link: 'https://www.printables.com/model/1', snippet: '  A clip\nfor a brush.  ' },
            { title: 'Plain http', link: 'http://example.com/file', snippet: 'skip' },
            { title: 'Signed in', link: 'https://user:secret@example.com/file', snippet: 'skip' }
          ]
        }
      }
    ];
    const foreignTokens = ['brave-token', ...cases.map((item) => item.token)];
    for (const item of cases) {
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(item.response), { status: 200 }));
      const hits = await item.search({ query, count: 5, apiKey: item.token, fetchFn });
      expect(hits, item.provider).toEqual(expected);
      expect(fetchFn, item.provider).toHaveBeenCalledTimes(1);
      const [url, init] = fetchFn.mock.calls[0]!;
      const wire = JSON.stringify({ url: String(url), init });
      if (item.provider === 'diffbot') {
        expect(String(url)).toBe('https://llm.diffbot.com/api/v1/web_search?text=climbing+brush+adapter+STL&size=5');
        expect(init?.method).toBe('GET');
        expect(init?.body).toBeUndefined();
      } else {
        expect(String(url)).toBe(item.endpoint);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual(item.body);
      }
      expect(String(url).startsWith(item.endpoint)).toBe(true);
      expect(init).toMatchObject({ redirect: 'error', headers: expect.objectContaining(item.headers) });
      expect(wire).toContain(item.token);
      for (const token of foreignTokens) {
        if (token === item.token) continue;
        expect(wire, `${item.provider} leaked ${token}`).not.toContain(token);
      }
      expect(String(url)).not.toContain(item.token);
      expect(String(init?.body ?? '')).not.toContain(item.token);
    }
  });

  it('reads only the selected service key and does not call another host', async () => {
    const stored: Record<string, string> = {
      'assistant.webSearch.braveApiKey': 'brave-token',
      'assistant.webSearch.apiKey.keenable': 'keenable-token',
      'assistant.webSearch.apiKey.diffbot': 'diffbot-token',
      'assistant.webSearch.apiKey.parallel': 'parallel-token',
      'assistant.webSearch.apiKey.nimble': 'nimble-token',
      'assistant.webSearch.apiKey.linkup': 'linkup-token',
      'assistant.webSearch.apiKey.exa': 'exa-token',
      'assistant.webSearch.apiKey.tavily': 'tavily-token',
      'assistant.webSearch.apiKey.serper': 'serper-token'
    };
    const endpoints: Record<string, string> = {
      brave: 'https://api.search.brave.com/res/v1/web/search',
      keenable: 'https://api.keenable.ai/v1/search',
      diffbot: 'https://llm.diffbot.com/api/v1/web_search',
      parallel: 'https://api.parallel.ai/v1/search',
      nimble: 'https://sdk.nimbleway.com/v2/search',
      linkup: 'https://api.linkup.so/v1/search',
      exa: 'https://api.exa.ai/search',
      tavily: 'https://api.tavily.com/search',
      serper: 'https://google.serper.dev/search'
    };
    const settingsFor = (provider: string | undefined) => {
      const reads: string[] = [];
      return {
        reads,
        settings: {
          get: async (key: string) => {
            if (key.endsWith('provider')) return provider ? { value: provider } : null;
            if (key.endsWith('endpoint')) return { value: 'http://searxng:8080' };
            return null;
          },
          getSecret: async (key: string) => {
            reads.push(key);
            return stored[key];
          }
        }
      };
    };
    for (const [provider, endpoint] of Object.entries(endpoints)) {
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ results: [], web: { results: [] }, search_results: [], organic: [] }), { status: 200 }));
      const { reads, settings } = settingsFor(provider);
      await searchConfiguredWeb({
        query: 'stl',
        count: 1,
        appConfig: { marker: provider } as never,
        fetchFn,
        settings
      });
      expect(reads, provider).toEqual([storedKey(provider)]);
      expect(fetchFn, provider).toHaveBeenCalledTimes(1);
      const [url, init] = fetchFn.mock.calls[0]!;
      expect(String(url).startsWith(endpoint), provider).toBe(true);
      const wire = JSON.stringify({ url: String(url), init });
      expect(wire, provider).toContain(stored[storedKey(provider)]);
      for (const [key, token] of Object.entries(stored)) {
        if (key === storedKey(provider)) continue;
        expect(wire, `${provider} sent ${key}`).not.toContain(token);
      }
      if (provider !== 'brave') expect(String(url)).not.toContain('api.search.brave.com');
      expect(String(url)).not.toContain('searxng');
    }

    for (const provider of Object.keys(endpoints)) {
      if (provider === 'brave') continue;
      const fetchFn = vi.fn<typeof fetch>();
      await expect(searchConfiguredWeb({
        query: 'stl',
        count: 1,
        appConfig: {} as never,
        fetchFn,
        settings: {
          get: async (key) => key.endsWith('provider') ? { value: provider } : { value: 'http://searxng:8080' },
          getSecret: async (key) => key === 'assistant.webSearch.braveApiKey' ? 'brave-token' : undefined
        }
      })).rejects.toMatchObject({ code: 'not_configured' });
      expect(fetchFn, provider).not.toHaveBeenCalled();
    }

    const unknownFetch = vi.fn<typeof fetch>();
    const unknownReads: string[] = [];
    await expect(searchConfiguredWeb({
      query: 'stl',
      count: 1,
      appConfig: {} as never,
      fetchFn: unknownFetch,
      settings: {
        get: async () => ({ value: 'bing' }),
        getSecret: async (key) => {
          unknownReads.push(key);
          return 'brave-token';
        }
      }
    })).rejects.toMatchObject({ code: 'not_configured' });
    expect(unknownFetch).not.toHaveBeenCalled();
    expect(unknownReads).toEqual([]);
  });

  it('surfaces a 401 or 403 from the tool as a rejected search', async () => {
    for (const status of [401, 403]) {
      const fetchFn = vi.fn<typeof fetch>(async () => new Response('secret-body', { status }));
      const tool = createAssistantWebSearchTool({
        maxResults: 1,
        maxSearchesPerRun: 1,
        search: (input) => tavilyWebSearch({
          query: input.query,
          count: input.count,
          apiKey: 'tavily-token',
          ...(input.signal ? { signal: input.signal } : {}),
          fetchFn
        })
      });
      const result = await tool.run({ appConfig: {} } as AssistantToolContext, { query: 'brush adapter' });
      expect(result.content).toMatchObject({
        status: 'unavailable',
        note: 'The search service rejected the request.'
      });
      expect(JSON.stringify(result.content)).not.toContain('tavily-token');
      expect(JSON.stringify(result.content)).not.toContain('secret-body');
    }
  });
});

function storedKey(provider: string): string {
  return provider === 'brave' ? 'assistant.webSearch.braveApiKey' : `assistant.webSearch.apiKey.${provider}`;
}
