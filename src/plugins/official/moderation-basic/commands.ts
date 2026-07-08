import type { CommandRouter } from '../../../adminBot/router/commandRouter';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import {
  commandText,
  groupPluginCommand,
  normalizeDomain,
  parseBoolean,
  parsePositiveInteger,
  parseUserReference,
  requireOfficialCommandRuntime,
  requireScopeId
} from '../shared';
import { parseModerationConfig } from './config';
import { evaluateTextRules } from './ruleEngine';
import { addWarning, listWarnings, pardonWarning } from './warningStore';

const pluginId = 'official.moderation-basic';

export function registerModerationCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router: CommandRouter = context.router;

  router.register('mod', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseModerationConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.moderation-basic.status', {
        enabled: String(config.enabled),
        dryRun: String(config.dryRun),
        linkPolicy: config.linkPolicy,
        bannedPhrasePolicy: config.bannedPhrasePolicy,
        mediaPolicy: config.mediaPolicy
      })
    };
  });

  router.register('mod', 'rules', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseModerationConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: [
        `linkPolicy=${config.linkPolicy}`,
        `allowedDomains=${config.allowedDomains.join(',') || 'none'}`,
        `blockedDomains=${config.blockedDomains.join(',') || 'none'}`,
        `bannedPhrases=${config.bannedPhrases.length}`,
        `mediaPolicy=${config.mediaPolicy}`,
        `flood=${config.flood.enabled ? 'on' : 'off'}`
      ].join('\n')
    };
  });

  router.register('mod', 'set', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const [key, value] = ctx.command.args;
    if (!key || value === undefined) {
      return { handled: true, text: ctx.t('official.moderation-basic.usageSet') };
    }
    await runtime.setConfig(scopeId, configPatch(key, value));
    return { handled: true, text: ctx.t('official.moderation-basic.updated') };
  });

  router.register('mod', 'allow-domain', groupPluginCommand(pluginId), async (ctx) => {
    return updateDomainList(ctx, runtime, 'allowedDomains');
  });

  router.register('mod', 'block-domain', groupPluginCommand(pluginId), async (ctx) => {
    return updateDomainList(ctx, runtime, 'blockedDomains');
  });

  router.register('mod', 'banned', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const config = parseModerationConfig(await runtime.configFor(scopeId));
    const [operation, ...rest] = ctx.command.args;
    const phrase = rest.join(' ').trim();
    if (operation === 'list') {
      return { handled: true, text: config.bannedPhrases.join('\n') || ctx.t('official.moderation-basic.noBannedPhrases') };
    }
    if (operation === 'add' && phrase) {
      await runtime.setConfig(scopeId, {
        bannedPhrases: [...new Set([...config.bannedPhrases, phrase])]
      });
      return { handled: true, text: ctx.t('official.moderation-basic.bannedPhraseAdded') };
    }
    if (operation === 'remove' && phrase) {
      await runtime.setConfig(scopeId, {
        bannedPhrases: config.bannedPhrases.filter((candidate) => candidate !== phrase)
      });
      return { handled: true, text: ctx.t('official.moderation-basic.bannedPhraseRemoved') };
    }
    return { handled: true, text: ctx.t('official.moderation-basic.usageBanned') };
  });

  router.register('mod', 'warn', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const { userWid, consumedArgs } = parseUserReference(ctx);
    const reason = commandText(ctx, consumedArgs) || 'manual warning';
    if (!userWid) {
      return { handled: true, text: ctx.t('official.moderation-basic.usageWarn') };
    }
    const config = parseModerationConfig(await runtime.configFor(scopeId));
    await addWarning({
      dataStore: runtime.dataStore,
      scopeId,
      userWid,
      reason,
      source: 'manual',
      ttlDays: config.warningTtlDays
    });
    return { handled: true, text: ctx.t('official.moderation-basic.warned', { user: userWid, reason }) };
  });

  router.register('mod', 'pardon', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const { userWid, consumedArgs } = parseUserReference(ctx);
    if (!userWid) {
      return { handled: true, text: ctx.t('official.moderation-basic.usagePardon') };
    }
    await pardonWarning(runtime.dataStore, scopeId, userWid, ctx.command.args[consumedArgs]);
    return { handled: true, text: ctx.t('official.moderation-basic.pardoned', { user: userWid }) };
  });

  router.register('mod', 'warnings', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const { userWid } = parseUserReference(ctx);
    if (!userWid) {
      return { handled: true, text: ctx.t('official.moderation-basic.usageWarnings') };
    }
    const warnings = await listWarnings(runtime.dataStore, scopeId, userWid);
    return {
      handled: true,
      text: warnings.length === 0
        ? ctx.t('official.moderation-basic.none')
        : warnings.map((warning) => `${warning.id}: ${warning.reason} expires=${warning.expiresAt}`).join('\n')
    };
  });

  router.register('mod', 'lock', groupPluginCommand(pluginId, { dangerous: true }), async (ctx) => {
    const durationSeconds = parsePositiveInteger(ctx.command.args[0]);
    const reason = ctx.command.args.slice(durationSeconds ? 1 : 0).join(' ') || 'manual moderation lock';
    const actions: PluginAction[] = [{
      type: 'group.lockMessages',
      groupWid: ctx.message.chatId,
      reason
    }];
    if (durationSeconds) {
      actions.push({
        type: 'plugin.enqueueJob',
        pluginId,
        jobName: 'temporary.lock.expire',
        scopeId: requireScopeId(ctx),
        runAt: new Date(Date.now() + durationSeconds * 1000),
        payload: { groupWid: ctx.message.chatId }
      });
    }
    return { handled: true, text: ctx.t('official.moderation-basic.locked'), pluginActions: actions };
  });

  router.register('mod', 'unlock', groupPluginCommand(pluginId, { dangerous: true }), async (ctx) => ({
    handled: true,
    text: ctx.t('official.moderation-basic.unlocked'),
    pluginActions: [{
      type: 'group.unlockMessages',
      groupWid: ctx.message.chatId,
      reason: commandText(ctx) || 'manual moderation unlock'
    }]
  }));

  router.register('mod', 'test', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseModerationConfig(await runtime.configFor(requireScopeId(ctx)));
    const text = commandText(ctx);
    const hostnames = [...text.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi)].map((match) => {
      try {
        return new URL((match[0] ?? '').startsWith('www.') ? `https://${match[0]}` : match[0] ?? '').hostname;
      } catch {
        return '';
      }
    }).filter(Boolean);
    const violations = evaluateTextRules(config, text, hostnames);
    return {
      handled: true,
      text: violations.length === 0
        ? ctx.t('official.moderation-basic.testClean')
        : violations.map((violation) => `${violation.source}: ${violation.reason} (${violation.policy})`).join('\n')
    };
  });
}

async function updateDomainList(
  ctx: CommandContext,
  runtime: ReturnType<typeof requireOfficialCommandRuntime>,
  field: 'allowedDomains' | 'blockedDomains'
) {
  const scopeId = requireScopeId(ctx);
  const domain = normalizeDomain(ctx.command.args[0] ?? '');
  if (!domain) {
    return {
      handled: true,
      text: ctx.t('official.moderation-basic.usageDomain', {
        command: field === 'allowedDomains' ? 'allow-domain' : 'block-domain'
      })
    };
  }
  const config = parseModerationConfig(await runtime.configFor(scopeId));
  await runtime.setConfig(scopeId, {
    [field]: [...new Set([...config[field], domain])]
  });
  return { handled: true, text: ctx.t('official.moderation-basic.updated') };
}

function configPatch(key: string, value: string): Record<string, unknown> {
  const bool = parseBoolean(value);
  switch (key) {
    case 'enabled':
    case 'dryRun':
    case 'notifyAdmins':
      return { [key]: bool ?? value === 'true' };
    case 'linkPolicy':
    case 'bannedPhrasePolicy':
    case 'mediaPolicy':
    case 'mediaViolationPolicy':
      return { [key]: value };
    case 'warningLimit':
    case 'warningTtlDays':
      return { [key]: parsePositiveInteger(value) ?? Number(value) };
    case 'flood.enabled':
      return { flood: { enabled: bool ?? value === 'true' } };
    case 'raid.enabled':
      return { raid: { enabled: bool ?? value === 'true' } };
    default:
      return { [key]: value };
  }
}
