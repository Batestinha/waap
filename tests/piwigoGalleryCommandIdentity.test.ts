import { bindHostPluginJobs } from './platform/plugins/official/testUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoricalRouter as CommandRouter } from './fixtures/historicalHost';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { HistoricalI18n as I18nService } from './fixtures/historicalHost';
import type { StableIdentityAddressResolution } from '../src/platform/identity/identityAddressService';
import { messageActorSchema } from '../src/platform/identity/messageActor';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import { registerPiwigoGalleryCommands } from '../.cache/official-plugin-tests/piwigo-gallery/src/commands';
import { PIWIGO_GALLERY_PLUGIN_ID } from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import { piwigoGalleryMessages } from '../.cache/official-plugin-tests/piwigo-gallery/src/messages';
import { identityAddressResolution } from './identityAddressTestDouble';
import { HistoricalPluginDataStore as MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';

const eligibilityMocks = vi.hoisted(() => ({
  listConfiguredScopes: vi.fn()
}));

vi.mock('../.cache/official-plugin-tests/piwigo-gallery/src/eligibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../.cache/official-plugin-tests/piwigo-gallery/src/eligibility')>();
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
  beforeEach(() => {
    eligibilityMocks.listConfiguredScopes.mockReset();
    vi.unstubAllGlobals();
  });

  it('does not retain the Piwigo-owned gallery signup route', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness();

    const result = await harness.route('/gallery signup Bruno', privateMessage());

    expect(result).toMatchObject({ handled: false });
    expect(eligibilityMocks.listConfiguredScopes).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not retain the removed gallery download route', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness();

    const result = await harness.route('/gallery download image 123', groupMessage());

    expect(result).toMatchObject({ handled: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.configFor).not.toHaveBeenCalled();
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

  it.each(['/accept', '/refuse'])('does not retain the removed link-decision route %s', async (body) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const harness = commandHarness();

    await expect(harness.route(body, privateMessage())).resolves.toMatchObject({
      handled: false
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.configFor).not.toHaveBeenCalled();
  });
});

function commandHarness() {
  const routerI18n = new I18nService();
  const router = new CommandRouter({
    authorize: vi.fn(async () => ({
      allowed: true,
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }))
  } as never, undefined, false, routerI18n);
  const configFor = vi.fn(async () => ({ enabled: true }));
  const translate = (key: string, params: Record<string, unknown> = {}) =>
    (piwigoGalleryMessages[key] ?? key)
      .replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
  registerPiwigoGalleryCommands(bindHostPluginJobs({
    router: router.forPlugin,
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example',
      TOPOMARE_OIDC_ISSUER: 'https://id.example/realms/topomare',
      TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'topomare-wabp-gallery-service',
      TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
      TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'piwigo-production',
      topomareWabpGalleryServiceOidcClientSecret: '0123456789abcdef'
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
    ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
    configFor,
    enabledFor: vi.fn(async () => true),
    setConfig: vi.fn(async () => undefined),
    enqueuePluginJob: vi.fn(async () => undefined)
  }, true));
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
    senderDisplayName: 'Bruno',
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
