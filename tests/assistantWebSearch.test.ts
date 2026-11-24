import { describe, expect, it, vi } from 'vitest';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { coreAssistantWebSearchOptions, createCoreAssistantTools } from '../src/platform/nlAssistant/coreTools';
import { pluginControlCoverageIssues } from '../src/platform/operatorConsole/controlCatalog/pluginControlCoverage';
import { assistantManifest } from '../src/plugins/official/nl-assistant/manifest';
import { assistantDeveloperPrompt } from '../src/platform/nlAssistant/model';
import type { AssistantToolContext, AssistantToolDescriptor } from '../src/platform/nlAssistant/tools';
import {
  ASSISTANT_WEB_SEARCH_TOOL,
  AssistantWebSearchError,
  braveWebSearch,
  createAssistantWebSearchTool,
  parseBraveWebResults,
  searchConfiguredWeb
} from '../src/platform/nlAssistant/webSearch';
import { nlAssistantControls } from '../src/plugins/official/nl-assistant/controls';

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
    expect(key?.storage).toEqual({ kind: 'bot-setting', key: 'assistant.webSearch.braveApiKey' });
    expect(key?.section).toBe('AI Assistant');
    expect(key?.sensitivity).toEqual({ sensitive: true, redact: 'configured-state' });
    expect(nlAssistantControls.filter((control) => control.storage.kind === 'plugin-scope-config' && control.storage.path.startsWith('web.'))
      .map((control) => control.storage.kind === 'plugin-scope-config' ? control.storage.path : '')).toEqual([
      'web.enabled',
      'web.maxResults',
      'web.maxSearchesPerRun'
    ]);
    expect(pluginControlCoverageIssues({
      plugins: [{ manifest: assistantManifest } as never],
      controls: nlAssistantControls
    })).toEqual([]);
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
    expect(result.content).toMatchObject({ status: 'unavailable', note: 'The web search key was rejected.' });
  });
});
