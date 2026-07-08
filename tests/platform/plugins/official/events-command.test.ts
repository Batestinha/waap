import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { I18nService } from '../../../../src/platform/i18n';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { MockTransportAdapter } from '../../../../src/platform/transport/transportTypes';
import { eventsPlugin } from '../../../../src/plugins/official/events';
import { eventsManifest, EVENTS_PLUGIN_ID } from '../../../../src/plugins/official/events/manifest';
import { MemoryPluginDataStore, normalizedMessage } from './testUtils';

describe('official.events command flow startup', () => {
  it('starts group event setup in the phone private chat for LID actors', async () => {
    const router = new CommandRouter({
      authorize: vi.fn().mockResolvedValue({
        allowed: true,
        scopeId: 'scope-1',
        groupId: 'group-1',
        groupWid: 'group@g.us',
        managementMode: 'MANAGE'
      })
    } as never, undefined, false, i18nForEvents());
    const dataStore = new MemoryPluginDataStore();
    const flowEngine = {
      startFlow: vi.fn().mockResolvedValue('flow-session-1'),
      registerPromptHandler: vi.fn()
    };

    eventsPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: i18nForEvents(),
      pluginId: EVENTS_PLUGIN_ID,
      manifest: eventsManifest,
      dataStore,
      ephemeralStore: new MemoryPluginEphemeralStore(EVENTS_PLUGIN_ID),
      configFor: vi.fn().mockResolvedValue({ enabled: true, timezone: 'Europe/Lisbon' }),
      enabledFor: vi.fn().mockResolvedValue(true),
      setConfig: vi.fn().mockResolvedValue(undefined),
      communityAnnouncementGroupWidForScope: vi.fn().mockResolvedValue('announce@g.us'),
      enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
    });

    const message = normalizedMessage({
      body: '/event',
      chatId: 'group@g.us',
      senderWid: '118000720031768@lid',
      authorWid: '118000720031768@lid',
      context: 'group'
    });
    const command = parseCommand('/event', message.mentionedWids);
    if (!command) {
      throw new Error('Expected /event to parse as a command.');
    }

    const result = await router.route({
      message,
      command,
      transport: new MockTransportAdapter(),
      actor: {
        wid: '118000720031768@lid',
        aliases: ['118000720031768@lid', '351928338869@c.us'],
        fromMe: false
      }
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: eventsManifest.defaultMessages['official.events.startedPrivate']
    });
    expect(flowEngine.startFlow).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      conversationChatId: '351928338869@c.us',
      conversationContext: 'private',
      initialData: expect.objectContaining({
        profile: 'climbing'
      }),
      definition: expect.objectContaining({
        initialStepId: 'q-climbing-place'
      }),
      message: expect.objectContaining({
        chatId: 'group@g.us',
        senderWid: '351928338869@c.us',
        authorWid: '351928338869@c.us'
      })
    }));
    expect(dataStore.values()[0]).toMatchObject({
      flowSessionId: 'flow-session-1',
      chatId: '351928338869@c.us',
      actorWid: '118000720031768@lid',
      actorAliases: ['118000720031768@lid', '351928338869@c.us']
    });
  });
});

function i18nForEvents(): I18nService {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  return i18n;
}
