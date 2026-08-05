import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { I18nService } from '../src/platform/i18n';
import type { StableIdentityAddressResolution } from '../src/platform/identity/identityAddressService';
import { messageActorSchema } from '../src/platform/identity/messageActor';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import { piwigoGalleryPlugin } from '../src/plugins/official/piwigo-gallery';
import { parsePiwigoGalleryConfig } from '../src/plugins/official/piwigo-gallery/config';
import { registerPiwigoGalleryCommands } from '../src/plugins/official/piwigo-gallery/commands';
import type { ConfiguredPiwigoGalleryScope } from '../src/plugins/official/piwigo-gallery/eligibility';
import {
  PIWIGO_GALLERY_PLUGIN_ID,
  piwigoGalleryDatabases
} from '../src/plugins/official/piwigo-gallery/manifest';
import { piwigoGalleryMessages } from '../src/plugins/official/piwigo-gallery/messages';
import {
  galleryDatabase,
  getLinkRequestForIdentity,
  saveLinkRequest
} from '../src/plugins/official/piwigo-gallery/store';
import { identityAddressResolution } from './identityAddressTestDouble';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';

const eligibilityMocks = vi.hoisted(() => ({
  listConfiguredScopes: vi.fn()
}));

vi.mock('../src/plugins/official/piwigo-gallery/eligibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plugins/official/piwigo-gallery/eligibility')>();
  return {
    ...actual,
    listConfiguredPiwigoGalleryEligibleScopes: eligibilityMocks.listConfiguredScopes
  };
});

const ACTOR_IDENTITY_ID = 'identity-actor';
const ACTOR_CANONICAL_WID = 'canonical@c.us';
const PIWIGO_ACCOUNT_WID = 'piwigo-account@c.us';
const ACTOR_DELIVERY_WID = 'actor@lid';
const DECOY_ALIAS_WID = 'decoy@c.us';

describe('Piwigo command identity contract', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  beforeEach(() => {
    eligibilityMocks.listConfiguredScopes.mockReset();
    vi.unstubAllGlobals();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const registry of registries.splice(0)) registry.closeAll();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('uses identityId once for scope discovery and addressBookWid once for account registration', async () => {
    eligibilityMocks.listConfiguredScopes.mockResolvedValue([configuredScope()]);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(requestBodyParam(init, 'whatsapp_jid')).toBe(PIWIGO_ACCOUNT_WID);
      expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
      return piwigoOk({ username: 'Diogo', pending: false });
    });
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness();

    const result = await harness.route('/register gallery Diogo', privateMessage());

    expect(result.response).toMatchObject({ kind: 'text' });
    expect(eligibilityMocks.listConfiguredScopes).toHaveBeenCalledOnce();
    expect(eligibilityMocks.listConfiguredScopes).toHaveBeenCalledWith(ACTOR_IDENTITY_ID, {
      defaultPiwigoBaseUrl: 'http://piwigo-gallery',
      defaultPiwigoBotSecret: 'secret'
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not retry aliases when the selected Piwigo account address is unlinked', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(requestBodyParam(init, 'whatsapp_jid')).toBe(PIWIGO_ACCOUNT_WID);
      return piwigoFail('No linked Piwigo account.', 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness();

    const result = await harness.route('/gallery download image 123', groupMessage());

    expect(result.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Piwigo account')
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(harness.configFor).toHaveBeenCalledWith('scope-1', ACTOR_IDENTITY_ID);
  });

  it('rejects an identity-less actor at the authoritative message-actor boundary', () => {
    const identityAddress = identityAddressResolution(ACTOR_DELIVERY_WID);
    const { identityId: _identityId, ...identityAddressWithoutId } = identityAddress;

    expect(messageActorSchema.safeParse({
      wid: ACTOR_CANONICAL_WID,
      identityAddress: identityAddressWithoutId,
      fromMe: false
    }).success).toBe(false);
    expect(eligibilityMocks.listConfiguredScopes).not.toHaveBeenCalled();
  });

  it('completes account links with addressBookWid instead of persisted or incoming aliases', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-command-identity-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-1',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('src/plugins/official/piwigo-gallery')
    };
    await migratePluginDatabases(options);
    const databases = createPluginDatabaseRegistry(options);
    registries.push(databases);
    const db = galleryDatabase(databases);
    saveLinkRequest(db, {
      requestId: 'request-1',
      requestToken: 'TOKEN1',
      identityId: ACTOR_IDENTITY_ID,
      whatsappJid: 'persisted-request@lid',
      siteLabel: 'gallery.example',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Gallery' }],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(requestBodyParam(init, 'whatsapp_jid')).toBe(PIWIGO_ACCOUNT_WID);
      expect(requestBodyParam(init, 'request_token')).toBe('TOKEN1');
      return piwigoOk({ status: 'approved', username: 'Diogo' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness(databases);

    const result = await harness.route('/accept', privateMessage());

    expect(result.response).toMatchObject({ kind: 'text' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(harness.configFor).toHaveBeenCalledWith('scope-1', ACTOR_IDENTITY_ID);
    expect(getLinkRequestForIdentity(db, ACTOR_IDENTITY_ID)).toBeUndefined();
  });
});

function commandHarness(databases?: PluginDatabaseRegistry) {
  const routerI18n = new I18nService();
  const router = new CommandRouter({
    authorize: vi.fn(async () => ({
      allowed: true,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, routerI18n);
  const configFor = vi.fn(async () => ({ enabled: true }));
  const translate = (key: string, params: Record<string, unknown> = {}) =>
    (piwigoGalleryMessages[key] ?? key)
      .replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
  registerPiwigoGalleryCommands({
    router,
    permissions: {} as never,
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
      PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
    } as never,
    flowEngine: {
      register: vi.fn(),
      registerPromptHandler: vi.fn()
    } as never,
    queue: { add: vi.fn(async () => undefined) } as never,
    i18n: {
      getDefaultLocale: () => 'en',
      translator: () => translate,
      translatorForIdentity: vi.fn(async () => translate)
    } as never,
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    manifest: piwigoGalleryPlugin.manifest,
    dataStore: new MemoryPluginDataStore(),
    databases,
    ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
    configFor,
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(async () => undefined),
    enqueuePluginJob: vi.fn(async () => undefined)
  });
  return {
    configFor,
    route: async (body: string, message: NormalizedMessage) => {
      const command = parseCommand(body, []);
      if (!command) throw new Error(`Not a command: ${body}`);
      const identityAddress: StableIdentityAddressResolution = {
        ...identityAddressResolution(
          ACTOR_DELIVERY_WID,
          [ACTOR_DELIVERY_WID, ACTOR_CANONICAL_WID, PIWIGO_ACCOUNT_WID, DECOY_ALIAS_WID],
          ACTOR_DELIVERY_WID
        ),
        canonicalWid: ACTOR_CANONICAL_WID,
        addressBookWid: PIWIGO_ACCOUNT_WID,
        identityId: ACTOR_IDENTITY_ID
      };
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: {
          wid: ACTOR_CANONICAL_WID,
          identityAddress,
          fromMe: false
        }
      });
    }
  };
}

function configuredScope(): ConfiguredPiwigoGalleryScope {
  return {
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    linkChoiceKey: 'group@g.us',
    scopeLabel: 'Gallery',
    label: 'Gallery',
    config: parsePiwigoGalleryConfig({ enabled: true }),
    connection: {
      piwigoBaseUrl: 'http://piwigo-gallery',
      botSecret: 'secret'
    }
  };
}

function privateMessage(): NormalizedMessage {
  return message({
    chatId: ACTOR_DELIVERY_WID,
    authorWid: ACTOR_DELIVERY_WID,
    senderWid: ACTOR_DELIVERY_WID,
    context: 'private'
  });
}

function groupMessage(): NormalizedMessage {
  return message({
    chatId: 'group@g.us',
    authorWid: ACTOR_DELIVERY_WID,
    senderWid: ACTOR_DELIVERY_WID,
    context: 'group'
  });
}

function message(patch: Partial<NormalizedMessage>): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'group@g.us',
    authorWid: ACTOR_DELIVERY_WID,
    senderWid: ACTOR_DELIVERY_WID,
    senderDisplayName: 'Diogo',
    fromMe: false,
    timestamp: new Date(),
    type: 'chat',
    body: '',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...patch
  };
}

function requestBodyParam(init: RequestInit | undefined, name: string): string | null {
  const body = init?.body;
  if (body instanceof URLSearchParams) return body.get(name);
  if (typeof body === 'string') return new URLSearchParams(body).get(name);
  return null;
}

function piwigoOk(result: unknown): Response {
  return new Response(JSON.stringify({ stat: 'ok', result }));
}

function piwigoFail(message: string, err: number): Response {
  return new Response(JSON.stringify({ stat: 'fail', err, message }));
}
