import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { I18nService } from '../src/platform/i18n';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';
import { formatWhatsappLinkRequestMessage } from '../src/runtime/botProfile/piwigoRuntimeActions';
import { parsePiwigoGalleryConfig } from '../src/plugins/official/piwigo-gallery/config';
import { linkChoiceCountForScopes, type ConfiguredPiwigoGalleryScope } from '../src/plugins/official/piwigo-gallery/eligibility';
import { piwigoGalleryPlugin } from '../src/plugins/official/piwigo-gallery';
import { piwigoGalleryMessages } from '../src/plugins/official/piwigo-gallery/messages';
import { PiwigoGalleryClient } from '../src/plugins/official/piwigo-gallery/piwigoClient';
import {
  deleteLinkRequest,
  digitsFromPhoneLike,
  getLinkRequestForPhoneDigits,
  getLinkRequestForWid,
  getLinkRequestForWids,
  resolveGalleryConnection,
  saveLinkRequest
} from '../src/plugins/official/piwigo-gallery/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('Piwigo gallery scoped contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not fall back to a global gallery connection record', async () => {
    const store = new MemoryPluginDataStore();
    await store.set('gallery.connection', {
      piwigoBaseUrl: 'https://stale.example',
      botSecret: 'stale-secret'
    });

    await expect(resolveGalleryConnection(store)).resolves.toBeUndefined();
  });

  it('uses deployment defaults and ignores stale scoped connection fields', async () => {
    const store = new MemoryPluginDataStore();
    const config = parsePiwigoGalleryConfig({
      enabled: true,
      piwigoBaseUrl: 'https://stale.example',
      botSecret: 'stale-secret'
    });

    expect(config).not.toHaveProperty('piwigoBaseUrl');
    expect(config).not.toHaveProperty('botSecret');
    await expect(resolveGalleryConnection(store, config, 'http://piwigo-gallery/', 'deployment-secret')).resolves.toEqual({
      piwigoBaseUrl: 'http://piwigo-gallery',
      botSecret: 'deployment-secret'
    });
  });

  it('uses the WABP Piwigo webservice namespace', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: {
        extensions: ['jpg']
      }
    })));
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    });
    await expect(client.acceptedTypes()).resolves.toEqual({ extensions: ['jpg'] });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gallery.example/ws.php?format=json&method=wabp.piwigo.media.acceptedTypes',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('accepts successful Piwigo JSON envelopes even when Piwigo sends an HTTP 401 status', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: {
        extensions: ['jpg']
      }
    }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    });

    await expect(client.acceptedTypes()).resolves.toEqual({ extensions: ['jpg'] });
  });

  it('indexes pending link requests by WhatsApp sender', async () => {
    const store = new MemoryPluginDataStore();
    await saveLinkRequest(store, {
      requestId: 'request-1',
      requestToken: 'abc123',
      whatsappJid: '351910000000@c.us',
      whatsappAliases: ['118000000000000@lid'],
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Family' }],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      expiresAt: new Date('2026-07-06T12:10:00.000Z').toISOString()
    });

    await expect(getLinkRequestForWid(store, '351910000000@c.us')).resolves.toMatchObject({
      requestToken: 'abc123',
      siteLabel: 'topomare.de'
    });
    await expect(getLinkRequestForWids(store, ['118000000000000@lid'])).resolves.toMatchObject({
      requestToken: 'abc123',
      whatsappJid: '351910000000@c.us'
    });

    await deleteLinkRequest(store, 'abc123');
    await expect(getLinkRequestForWid(store, '351910000000@c.us')).resolves.toBeUndefined();
    await expect(getLinkRequestForWid(store, '118000000000000@lid')).resolves.toBeUndefined();
  });

  it('indexes pending link requests by normalized phone without treating LIDs as phone numbers', async () => {
    const store = new MemoryPluginDataStore();
    await saveLinkRequest(store, {
      requestId: 'request-1',
      requestToken: 'phone123',
      phone: '+351 910 000 000',
      whatsappJid: '118000000000000@lid',
      whatsappAliases: [],
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Family' }],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      expiresAt: new Date('2026-07-06T12:10:00.000Z').toISOString()
    });

    expect(digitsFromPhoneLike('118000000000000@lid')).toBe('');
    await expect(getLinkRequestForPhoneDigits(store, '351910000000')).resolves.toMatchObject({
      requestToken: 'phone123',
      whatsappJid: '118000000000000@lid'
    });

    await deleteLinkRequest(store, 'phone123');
    await expect(getLinkRequestForPhoneDigits(store, '+351 910 000 000')).resolves.toBeUndefined();
  });

  it('uses the pending request scope translator for tokenless accept replies', async () => {
    const store = new MemoryPluginDataStore();
    await saveLinkRequest(store, {
      requestId: 'request-1',
      requestToken: 'accept123',
      phone: '+351 910 000 000',
      whatsappJid: '351910000000@c.us',
      whatsappAliases: [],
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-pt', label: 'Familia' }],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString()
    });
    const translatorForIdentity = vi.fn(async (_wid: string, scopeId?: string | undefined) => (
      key: string,
      params: Record<string, unknown> = {}
    ) => {
      if (key === 'official.piwigo-gallery.linkConfirmed') return `Ligacao ${scopeId}: ${params.username}`;
      if (key === 'official.piwigo-gallery.failed') return `Falha ${scopeId}: ${params.reason}`;
      return piwigoGalleryMessages[key]?.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? '')) ?? key;
    });
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: {} as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: { translatorForIdentity } as never,
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: { status: 'approved', username: 'Diogo Batista' }
    }))));

    const result = await routePiwigoCommand(router, '/accept', {
      chatId: '351910000000@c.us',
      senderWid: '351910000000@c.us',
      authorWid: '351910000000@c.us',
      context: 'private'
    });

    expect(translatorForIdentity).toHaveBeenCalledWith('351910000000@c.us', 'scope-pt');
    expect(result.response).toMatchObject({ kind: 'text', text: 'Ligacao scope-pt: Diogo Batista' });
  });

  it('counts child groups under one community as a single link choice', () => {
    const scope = (groupWid: string, linkChoiceKey: string): ConfiguredPiwigoGalleryScope => ({
      scopeId: 'community-scope',
      groupId: groupWid,
      groupWid,
      linkChoiceKey,
      label: groupWid,
      config: parsePiwigoGalleryConfig({ enabled: true }),
      connection: {
        piwigoBaseUrl: 'http://piwigo-gallery',
        botSecret: 'secret'
      }
    });

    expect(linkChoiceCountForScopes([
      scope('child-a@g.us', 'community@g.us'),
      scope('child-b@g.us', 'community@g.us')
    ])).toBe(1);
    expect(linkChoiceCountForScopes([
      scope('child-a@g.us', 'community-a@g.us'),
      scope('child-b@g.us', 'community-b@g.us')
    ])).toBe(2);
  });

  it('formats tokenless WhatsApp link prompts with scope guidance only when needed', () => {
    const t = (key: string, params: Record<string, unknown> = {}) => (
      piwigoGalleryMessages[key] ?? key
    ).replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));

    expect(formatWhatsappLinkRequestMessage(t, 'Diogo', 'topomare.de', 1)).toBe(
      "Request to link this WhatsApp account to topomare.de account 'Diogo'. Reply /accept or /refuse."
    );
    expect(formatWhatsappLinkRequestMessage(t, 'Diogo', 'topomare.de', 2)).toBe(
      "Request to link this WhatsApp account to topomare.de account 'Diogo'. Reply /accept or /refuse. After accepting, go back to topomare.de to choose the group associated with this link."
    );
  });
});

async function routePiwigoCommand(
  router: CommandRouter,
  body: string,
  messagePatch: Partial<NormalizedMessage>
) {
  const message = {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-07-06T12:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'group',
    ...messagePatch
  } satisfies NormalizedMessage;
  const command = parseCommand(body, message.mentionedWids);
  if (!command) {
    throw new Error(`Not a command: ${body}`);
  }
  return router.route({
    message,
    command,
    transport: new MockTransportAdapter(),
    actor: { wid: message.senderWid, aliases: [message.senderWid], fromMe: false }
  });
}
