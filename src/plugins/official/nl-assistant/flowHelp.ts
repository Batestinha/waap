import { choiceReplyRequestsHelp, isFlowHelpAcceptance, type FlowChoiceHelp, type FlowChoiceHelpInput } from '../../../adminBot/flows/flowChoiceHelp';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import { checkAssistantQuota, createAssistantModelFromSettings, runAssistant, type AssistantConfig } from '../../../platform/nlAssistant';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import { assistantAuditRecordsToPluginActions } from './auditAdapter';

const HELP_OFFER_SECONDS = 600;
const HELP_OFFER_MILLISECONDS = HELP_OFFER_SECONDS * 1000;

interface FlowHelpScope {
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  config: AssistantConfig;
  locale: string;
}

interface FlowHelpOffer {
  owner: string;
  body: string;
}

export function createAssistantFlowChoiceHelp(deps: {
  appConfig: AppConfig;
  store: PluginEphemeralStore;
  mentionsBot(message: FlowChoiceHelpInput['message']): Promise<boolean>;
  authorize(input: FlowChoiceHelpInput): Promise<FlowHelpScope | undefined>;
  deliver(input: FlowChoiceHelpInput, scope: FlowHelpScope, text: string, audit: PluginAction[]): Promise<void>;
}): FlowChoiceHelp {
  const prefix = 'flow-choice-help:' + deps.appConfig.RUNTIME_BINDING_ID;
  const owner = (input: FlowChoiceHelpInput) => JSON.stringify([input.chatId, input.actorIdentityId, input.promptId]);
  const offerKey = (messageId: string) => `${prefix}:offer:${messageId}`;

  async function answer(input: FlowChoiceHelpInput, scope: FlowHelpScope, body: string): Promise<boolean> {
    if (!await input.isCurrent()) return false;
    if (!await deps.store.setIfAbsent(`${prefix}:answer:${input.message.id}`, true, HELP_OFFER_MILLISECONDS)) return true;
    const options = input.options.slice(0, 100);
    const fallback = input.t('core.flow.choice.helpStep', {
      question: input.question,
      options: options.map(option => `${option.number}. ${option.label}${option.description ? ` — ${option.description}` : ''}`).join('\n'),
      min: input.minSelections,
      max: input.maxSelections
    });
    const quota = await checkAssistantQuota({
      quotaKey: 'official.nl-assistant', config: scope.config, actorIdentityId: input.actorIdentityId,
      scopeId: scope.scopeId, invocation: 'quote', threadRole: 'continuation',
      chatSurface: input.message.context, plane: 'managed_group', translate: input.t
    });
    const audit = quota.kind === 'bypass' ? [] : assistantAuditRecordsToPluginActions(quota.auditRecords);
    let text = quota.kind === 'blocked' ? quota.text : fallback;
    if (quota.kind !== 'blocked' && scope.config.model.provider !== 'deterministic') {
      try {
        const result = await runAssistant({
          question: body.slice(0, scope.config.maxQuestionLength),
          context: {
            mode: 'flow_help', locale: scope.locale, prompt: input.question.slice(0, 4000),
            options: options.map(option => ({ ...option, label: option.label.slice(0, 500), description: option.description?.slice(0, 1000) })),
            minSelections: input.minSelections, maxSelections: input.maxSelections, fallback: ''
          },
          config: scope.config, model: await createAssistantModelFromSettings(scope.config, deps.appConfig, { scopeId: scope.scopeId }), tools: [], maxSteps: 1,
          executeTool: async call => ({ id: call.id, name: call.name, status: 'denied', content: {} })
        });
        if (result.kind === 'final' && result.text.trim()) text = result.text;
      } catch {
        // The rendered prompt and choices also work when a provider is unavailable.
      }
    }
    if (await input.isCurrent()) await deps.deliver(input, scope, text, audit);
    return true;
  }

  return {
    async explicit(input) {
      const body = input.message.body.trim();
      if (!choiceReplyRequestsHelp(body) || !await deps.mentionsBot(input.message)) return false;
      const scope = await deps.authorize(input);
      if (!scope) return false;
      await answer(input, scope, body);
      return true;
    },
    async accept(input) {
      const reply = input.message.replyTo?.messageId;
      if (!reply || !isFlowHelpAcceptance(input.message.body)) return false;
      const offer = await deps.store.get<FlowHelpOffer>(offerKey(reply));
      if (offer?.owner !== owner(input)) return false;
      const scope = await deps.authorize(input);
      if (scope && await deps.store.setIfAbsent(`${prefix}:accepted:${reply}`, true, HELP_OFFER_MILLISECONDS)) {
        await answer(input, scope, offer.body);
      }
      return true;
    },
    async invalid(input, error) {
      const body = input.message.body.trim();
      if (!body || body.startsWith('/') || (input.message.fromMe && input.message.context === 'group')) return undefined;
      const direct = choiceReplyRequestsHelp(body);
      if (!direct && error.code !== 'unrecognized'
        && await deps.store.increment(`${prefix}:errors:${owner(input)}`, HELP_OFFER_SECONDS) < 2) return undefined;
      const scope = await deps.authorize(input);
      if (!scope || !await input.isCurrent()) return undefined;
      if (direct) return await answer(input, scope, body) ? 'answered' : undefined;
      return await deps.store.setIfAbsent(`${prefix}:offered:${owner(input)}`, true, HELP_OFFER_MILLISECONDS) ? 'offer' : undefined;
    },
    async offered(input, messageId) {
      await deps.store.set(offerKey(messageId), { owner: owner(input), body: input.message.body.slice(0, 4000) }, HELP_OFFER_SECONDS);
    }
  };
}
