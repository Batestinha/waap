import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginParticipantChangeEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import type { TranslateFn } from '../../../platform/i18n';
import { buildScopeNewcomerGuideMessages, type NewcomerGuideExposureFilter } from '../../../adminBot/router/scopeGuide';
import { addSeconds } from '../shared';
import { generateCaptcha } from './captcha';
import { parseOnboardingConfig } from './config';
import {
  clearCaptcha,
  clearPendingRules,
  clearProbation,
  getCaptcha,
  hasPendingRules,
  setCaptcha,
  setPendingRules,
  setProbation
} from './onboardingStore';

export function createOnboardingHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onParticipantChange(event) {
      const config = parseOnboardingConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !event.groupWid) {
        return;
      }
      const actions: PluginAction[] = [];
      if (event.action === 'membership_request') {
        for (const userWid of event.affectedWids) {
          actions.push({
            type: 'audit.record',
            action: 'onboarding.membership.request',
            targetJson: { userWid, scopeId: event.scopeId }
          });
          if (config.membershipRequests.autoApprove && !config.membershipRequests.autoReject) {
            actions.push({ type: 'group.approveMembershipRequest', groupWid: event.groupWid, userWid, reason: 'onboarding auto-approve' });
          } else if (config.membershipRequests.autoReject) {
            actions.push({ type: 'group.rejectMembershipRequest', groupWid: event.groupWid, userWid, reason: 'onboarding auto-reject' });
          }
        }
        return actions;
      }

      if (isArrival(event)) {
        for (const userWid of event.affectedWids) {
          const t = await context.i18n.translatorForIdentity(userWid, event.scopeId);
          if (config.joinLog.enabled) {
            actions.push({
              type: 'audit.record',
              action: 'onboarding.participant.arrived',
              targetJson: { userWid, scopeId: event.scopeId, action: event.action }
            });
          }
          if (config.welcome.enabled) {
            actions.push({
              type: 'message.sendText',
              chatId: event.chatId,
              text: config.welcome.message.replace('{user}', userWid)
            });
          }
          if (config.rules.enabled && config.rules.text.trim().length > 0) {
            actions.push({ type: 'message.sendText', chatId: event.chatId, text: config.rules.text });
          }
          if (config.rules.requireAcceptance) {
            await setPendingRules(context.dataStore, event.scopeId, userWid);
          }
          if (config.captcha.enabled) {
            const challenge = generateCaptcha(event.scopeId, userWid, event.receivedAt);
            await setCaptcha(context.ephemeralStore, event.scopeId, userWid, challenge, config.captcha.ttlSeconds);
            actions.push({
              type: 'message.sendText',
              chatId: event.chatId,
              text: t('official.onboarding-rules.captchaPrompt', {
                user: userWid,
                answer: challenge.answer
              })
            });
            actions.push({
              type: 'plugin.enqueueJob',
              pluginId: context.pluginId,
              jobName: 'captcha.timeout',
              scopeId: event.scopeId,
              runAt: addSeconds(event.receivedAt, config.captcha.ttlSeconds),
              payload: { userWid, groupWid: event.groupWid }
            });
          }
          if (config.probation.enabled) {
            const expiresAt = addSeconds(event.receivedAt, config.probation.durationSeconds);
            await setProbation(context.dataStore, event.scopeId, userWid, expiresAt);
            actions.push({
              type: 'plugin.enqueueJob',
              pluginId: context.pluginId,
              jobName: 'probation.expire',
              scopeId: event.scopeId,
              runAt: expiresAt,
              payload: { userWid, groupWid: event.groupWid }
            });
          }
          if (config.newcomerGuide.enabled) {
            const guideMessages = await buildNewcomerGuideMessages(context, event, userWid, t, config.newcomerGuide.maxEntries, {
              exposureMode: config.newcomerGuide.exposureMode,
              includeCommands: config.newcomerGuide.includeCommands,
              excludeCommands: config.newcomerGuide.excludeCommands,
              includeFamilies: config.newcomerGuide.includeFamilies,
              excludeFamilies: config.newcomerGuide.excludeFamilies,
              includeDangerous: config.newcomerGuide.includeDangerous
            });
            if (guideMessages.length > 0) {
              actions.push({
                type: 'message.sendText',
                chatId: config.newcomerGuide.delivery === 'private' ? userWid : event.chatId,
                text: [t('official.onboarding-rules.newcomerGuideIntro'), ...guideMessages].join('\n\n'),
                ...(config.newcomerGuide.delivery === 'private' ? {
                  privateDeliveryFallback: {
                    chatId: event.chatId,
                    mentionedWids: [userWid]
                  }
                } : {})
              });
            }
          }
        }
        return actions;
      }

      if (event.action === 'leave' || event.action === 'remove') {
        return event.affectedWids.map((userWid): PluginAction => ({
          type: 'audit.record',
          action: 'onboarding.participant.departed',
          targetJson: { userWid, scopeId: event.scopeId, action: event.action }
        }));
      }
    },

    async onMessage(event) {
      const config = parseOnboardingConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !event.groupWid) {
        return;
      }
      const body = event.message.body.trim();
      const t = await context.i18n.translatorForIdentity(event.actorWid, event.scopeId);
      if (await hasPendingRules(context.dataStore, event.scopeId, event.actorWid)) {
        if (body.toLowerCase() === config.rules.acceptancePhrase.toLowerCase()) {
          await clearPendingRules(context.dataStore, event.scopeId, event.actorWid);
          return [{ type: 'message.sendText', chatId: event.message.chatId, text: t('official.onboarding-rules.accepted') }];
        }
      }
      const captcha = await getCaptcha(context.ephemeralStore, event.scopeId, event.actorWid);
      if (captcha) {
        if (body === captcha.answer) {
          await clearCaptcha(context.ephemeralStore, event.scopeId, event.actorWid);
          return [{ type: 'message.sendText', chatId: event.message.chatId, text: t('official.onboarding-rules.captchaPassed') }];
        }
        return [{ type: 'message.sendText', chatId: event.message.chatId, text: t('official.onboarding-rules.captchaFailed') }];
      }
    },

    async onPluginJob(job) {
      const config = parseOnboardingConfig(await context.configFor(job.scopeId));
      const payload = jobPayload(job.payload);
      if (!payload) {
        return;
      }
      if (job.jobName === 'captcha.timeout') {
        const pending = await getCaptcha(context.ephemeralStore, job.scopeId, payload.userWid);
        if (!pending) {
          return;
        }
        await clearCaptcha(context.ephemeralStore, job.scopeId, payload.userWid);
        const actions: PluginAction[] = [{
          type: 'audit.record',
          action: 'onboarding.captcha.timeout',
          targetJson: { scopeId: job.scopeId, userWid: payload.userWid }
        }];
        if (config.captcha.removeOnTimeout && payload.groupWid) {
          actions.push({
            type: 'group.removeParticipant',
            groupWid: payload.groupWid,
            userWid: payload.userWid,
            reason: 'captcha timeout'
          });
        }
        return actions;
      }
      if (job.jobName === 'probation.expire') {
        await clearProbation(context.dataStore, job.scopeId, payload.userWid);
        return [{
          type: 'audit.record',
          action: 'onboarding.probation.expired',
          targetJson: { scopeId: job.scopeId, userWid: payload.userWid }
        }];
      }
    }
  };
}

function isArrival(event: PluginParticipantChangeEvent): boolean {
  return event.action === 'join' || event.action === 'add' || event.action === 'membership_approved';
}

function jobPayload(payload: unknown): { userWid: string; groupWid?: string | undefined } | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as { userWid?: unknown; groupWid?: unknown };
  return typeof record.userWid === 'string'
    ? { userWid: record.userWid, ...(typeof record.groupWid === 'string' ? { groupWid: record.groupWid } : {}) }
    : undefined;
}

async function buildNewcomerGuideMessages(
  context: PluginRuntimeContext,
  event: PluginParticipantChangeEvent,
  userWid: string,
  t: TranslateFn,
  maxEntries: number,
  exposure: NewcomerGuideExposureFilter
): Promise<string[]> {
  const commands = context.commandInventory?.() ?? [];
  if (commands.length === 0) {
    return [];
  }
  const botCapabilities = event.groupWid && context.botCapabilitiesFor
    ? await safeRead(() => context.botCapabilitiesFor!(event.groupWid!))
    : undefined;
  return buildScopeNewcomerGuideMessages({
    commands,
    scopeId: event.scopeId,
    ...(event.groupId ? { groupId: event.groupId } : {}),
    ...(event.groupWid ? { groupWid: event.groupWid } : {}),
    actorWid: userWid,
    t,
    ...(context.catalog ? { catalog: context.catalog } : {}),
    ...(botCapabilities ? { botCapabilities } : {}),
    ...(context.explainPermission ? { explainPermission: context.explainPermission } : {}),
    maxEntries,
    exposure
  });
}

async function safeRead<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}
