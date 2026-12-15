import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../../platform/config/runtimeConfig';
import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { buildAssistantContext } from '../../../platform/nlAssistant/context';
import { checkAssistantQuota, PrismaAssistantQuotaStore } from '../../../platform/nlAssistant/quota';
import { createAssistantModelFromSettings } from '../../../platform/nlAssistant/accounts';
import { runAssistant } from '../../../platform/nlAssistant/assistant';
import { configuredReplyStyle } from '../../../platform/nlAssistant/replyStyle';
import { parseAssistantConfig } from '../../../platform/nlAssistant/config';
import { assistantManifest } from './manifest';

/** A separate, text-only invocation. Never attach the group tools, operator catalog, archive or ambient conversation. */
export function personalAssistant(db: PrismaClient, app: AppConfig): BotPlugin {
  return {
    manifest: { ...assistantManifest, kind: 'bot', coreApiRange: '^0.3.98',
      execution: { version: 1, environments: ['private','self'] }, commands: ['/assistant'], requiredPermissions: [] },
    async onExecution(ctx) {
      if (!ctx.actorId || !ctx.conversation) return;
      const config = parseAssistantConfig(ctx.config);
      if (!config.enabled || !config.personalMessages) return;
      const question = ctx.conversation.text.trim().replace(/^\/assistant(?:\s+|$)/i, '').trim();
      if (!question) return;
      if (question.length > config.maxQuestionLength) return {
        reply: ctx.t('official.nl-assistant.questionTooLong', { limit: String(config.maxQuestionLength) })
      };
      const allowed = config.access.allowedPeopleByUnit?.[ctx.unitId];
      if (allowed) {
        const expiry = allowed[ctx.actorId];
        if (expiry === undefined || (expiry !== null && expiry <= Date.now())) return;
      }
      const quota = await checkAssistantQuota({ quotaKey: assistantManifest.pluginId, config, actorIdentityId: ctx.actorId,
        scopeId: ctx.unitId, invocation: 'direct', chatSurface: 'private', threadRole: 'starter', plane: 'personal',
        store: new PrismaAssistantQuotaStore(db, app.WHATSAPP_ACCOUNT_ID, app.RUNTIME_BINDING_ID) });
      if (quota.kind === 'blocked') return { reply: quota.text };
      const owner = { ownerBotId: ctx.botId, unitId: ctx.unitId };
      const voice = await db.assistantScopePersonality.upsert({ where: { ownerBotId_unitId: owner },
        create: { ...owner, mode: 'REVIEW' }, update: {} });
      const limited = { ...config, allowCommandExecution: false, requireConfirmation: true };
      const context = await buildAssistantContext({ scopeId: ctx.unitId, actorWid: 'requester', plane: 'personal',
        permission: { allowed: true, reasons: [] }, assistantConfig: limited, replyStyle: configuredReplyStyle(voice?.replyStyle) });
      const model = await createAssistantModelFromSettings(limited, app, { db, scopeId: ctx.profileId });
      const result = await runAssistant({ question, context, model, config: limited, tools: [],
        executeTool: async () => { throw new Error('No tools in personal conversations.'); } });
      return { reply: result.text };
    }
  };
}
