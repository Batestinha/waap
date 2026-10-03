import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import {
  HelpCommand,
  type ResolveScopedAssistantHelp
} from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('HelpCommand assistant selection boundary', () => {
  it('keeps exact deterministic paths authoritative and does not call AI', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>();
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(['/status']));

    expect(resolveNaturalLanguageHelp).not.toHaveBeenCalled();
    expect(responseText(result)).toContain('Usage: /status');
  });

  it('passes only the scoped public snapshot, validates the selection, and renders the leaf deterministically', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>(async (input) => {
      expect(input.query).toBe('how do I check whether the bot is ready?');
      expect(JSON.stringify(input.snapshot)).not.toMatch(/sourceCommand|searchText|secret-action|scope-|@g\.us/);
      const feature = input.snapshot.features[0]!;
      const topic = feature.topics[0]!;
      const leaf = topic.leaves[0]!;
      return {
        selection: {
          featureId: feature.featureId,
          topicId: topic.topicId,
          leafId: leaf.leafId
        },
        pluginActions: [{
          type: 'audit.record',
          action: 'assistant.help.selected',
          metadataJson: { source: 'test' }
        }]
      };
    });
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(['how', 'do', 'I', 'check', 'whether', 'the', 'bot', 'is', 'ready?']));

    expect(responseText(result)).toContain('Most relevant: /status.');
    expect(responseText(result)).toContain('Usage: /status');
    expect(result.pluginActions).toEqual([expect.objectContaining({ action: 'assistant.help.selected' })]);
  });

  it('rejects unknown IDs and unsafe prose, then uses ranked or root deterministic fallback', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>(async () => ({
      selection: {
        featureId: 'hidden-feature',
        topicId: 'hidden-topic',
        leafId: '/secret-action'
      },
      pluginActions: [{
        type: 'audit.record',
        action: 'assistant.help.invalid-selection',
        metadataJson: {}
      }]
    }));
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(['quantum', 'banana']));

    expect(responseText(result)).toContain('Help');
    expect(responseText(result)).not.toMatch(/hidden-feature|secret-action|scope-secret|API key/i);
    expect(result.pluginActions).toEqual([expect.objectContaining({ action: 'assistant.help.invalid-selection' })]);
  });

  it('ignores free-form callback prose and uses a localized deterministic match summary', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>(async (input) => {
      const feature = input.snapshot.features[0]!;
      const topic = feature.topics[0]!;
      const leaf = topic.leaves[0]!;
      return {
        selection: {
          featureId: feature.featureId,
          topicId: topic.topicId,
          leafId: leaf.leafId
        },
        explanation: 'Use /status without any required checks. Hidden Gallery Sync is also enabled.'
      } as never;
    });
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(
      ['como', 'posso', 'ver', 'o', 'estado?'],
      translatePt
    ));
    const text = responseText(result);

    expect(text).toContain('Mais relevante: /status.');
    expect(text).toContain('Utilização: /status');
    expect(text).not.toMatch(/without any|required checks|Gallery Sync/i);
  });

  it('falls back deterministically when the callback fails', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>(async () => {
      throw new Error('provider unavailable');
    });
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(['how', 'do', 'I', 'check', 'status?']));

    expect(responseText(result)).toContain('/status');
    expect(responseText(result)).not.toContain('provider unavailable');
  });

  it('falls back deterministically when the assistant availability gate rejects AI', async () => {
    const resolveNaturalLanguageHelp = vi.fn<ResolveScopedAssistantHelp>(async () => undefined);
    const helper = fixture(resolveNaturalLanguageHelp);

    const result = await helper.handle(context(['how', 'do', 'I', 'check', 'status?']));

    expect(resolveNaturalLanguageHelp).toHaveBeenCalledOnce();
    expect(responseText(result)).toContain('/status');
    expect(responseText(result)).not.toContain('Most relevant:');
  });
});

function fixture(resolveNaturalLanguageHelp: ResolveScopedAssistantHelp): HelpCommand {
  const router = new CommandRouter({} as never);
  router.register('status', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.status.family',
      usage: '/status',
      descriptionKey: 'test.status.description',
      aliases: ['ready'],
      keywords: ['status', 'ready', 'health']
    }
  }, async () => ({ handled: true }));
  router.register('secret-action', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.secret.family',
      usage: '/secret-action',
      descriptionKey: 'test.secret.description',
      hidden: true
    }
  }, async () => ({ handled: true }));

  const db = {
    whatsAppSession: { findFirst: vi.fn(async () => null) },
    waIdentity: { findUnique: vi.fn(async () => null) }
  };
  return new HelpCommand(router, {
    db: db as never,
    access: {} as never,
    knownAccounts: {
      classifyIdentity: vi.fn(async () => ({
        known: true,
        type: 'bot_admin',
        accessPlanes: ['bot_admin']
      }))
    } as never,
    whatsAppAccountId: 'account-1',
    runtimeBindingId: 'runtime-1',
    explainPermission: async () => ({ allowed: true, reasons: [] }),
    hasCurrentManagedGroupMembership: async () => true,
    privateManagedTargetResolver: {
      list: vi.fn(async () => [])
    } as never,
    resolveNaturalLanguageHelp
  });
}

function context(args: string[], t = translate) {
  return {
    message: message(),
    actor: testMessageActor('owner@c.us'),
    command: {
      namespace: 'help',
      args,
      rawArgs: args.join(' '),
      rawBody: ['/help', ...args].join(' '),
      mentions: []
    },
    transport: new MockTransportAdapter(),
    locale: 'en',
    t,
    targets: {},
    remainingArgs: args
  } as never;
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-01T12:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function responseText(result: Awaited<ReturnType<HelpCommand['handle']>>): string {
  const value = result.response?.kind === 'text' ? result.response.text : result.text;
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

function translate(key: string, params: Record<string, unknown> = {}): string {
  const messages: Record<string, string> = {
    'test.status.family': 'Status',
    'test.status.description': 'Check whether the bot is ready.',
    'test.secret.family': 'Secret',
    'test.secret.description': 'Hidden operator information.',
    'core.help.noneAvailable': 'No help.',
    'core.help.indexTitle': 'Help',
    'core.help.indexIntro': 'Features available here:',
    'core.help.fallbackTopicTitle': 'Commands',
    'core.help.fallbackTopicSummary': 'Available commands.',
    'core.help.usageLabel': 'Usage',
    'core.help.instructionsLabel': 'Requirements',
    'core.help.examplesLabel': 'Examples',
    'core.help.dangerousLabel': 'dangerous',
    'core.help.confirmationLabel': 'confirmation required',
    'core.help.pageLabel': 'Page {page}/{pages}.',
    'core.help.nextPageRoot': 'Next: /help --page {page}',
    'core.help.nextPagePath': 'Next: /help {path} --page {page}',
    'core.help.matchesTitle': 'Matches for {query}',
    'core.help.assistantMatch': 'Most relevant: {title}.'
  };
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    messages[key] ?? key
  );
}

function translatePt(key: string, params: Record<string, unknown> = {}): string {
  const messages: Record<string, string> = {
    'test.status.family': 'Estado',
    'test.status.description': 'Verifica se o bot está pronto.',
    'core.help.noneAvailable': 'Sem ajuda.',
    'core.help.indexTitle': 'Ajuda',
    'core.help.indexIntro': 'Funcionalidades disponíveis:',
    'core.help.fallbackTopicTitle': 'Comandos',
    'core.help.fallbackTopicSummary': 'Comandos disponíveis.',
    'core.help.usageLabel': 'Utilização',
    'core.help.instructionsLabel': 'Requisitos',
    'core.help.examplesLabel': 'Exemplos',
    'core.help.dangerousLabel': 'perigoso',
    'core.help.confirmationLabel': 'confirmação obrigatória',
    'core.help.pageLabel': 'Página {page}/{pages}.',
    'core.help.nextPageRoot': 'Seguinte: /help --page {page}',
    'core.help.nextPagePath': 'Seguinte: /help {path} --page {page}',
    'core.help.matchesTitle': 'Resultados para {query}',
    'core.help.assistantMatch': 'Mais relevante: {title}.'
  };
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    messages[key] ?? key
  );
}
