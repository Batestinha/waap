import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { commandText, groupPluginCommand, parseBoolean, requireOfficialCommandRuntime, requireScopeId } from '../shared';
import { parseOnboardingConfig } from './config';

const pluginId = 'official.onboarding-rules';

export function registerOnboardingCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('welcome', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.onboarding-rules.status', {
        enabled: String(config.enabled),
        welcome: String(config.welcome.enabled),
        rules: String(config.rules.enabled),
        captcha: String(config.captcha.enabled),
        probation: String(config.probation.enabled)
      })
    };
  });
  router.register('welcome', 'set', groupPluginCommand(pluginId), async (ctx) => {
    await runtime.setConfig(requireScopeId(ctx), { welcome: { message: commandText(ctx) } });
    return { handled: true, text: ctx.t('official.onboarding-rules.updated') };
  });
  router.register('welcome', 'test', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return { handled: true, text: config.welcome.message.replace('{user}', ctx.message.senderWid) };
  });
  router.register('welcome', 'on', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { welcome: { enabled: true } }));
  router.register('welcome', 'off', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { welcome: { enabled: false } }));

  router.register('rules', 'show', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return { handled: true, text: config.rules.text || ctx.t('official.onboarding-rules.noRules') };
  });
  router.register('rules', 'set', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { rules: { text: commandText(ctx) } }));
  router.register('rules', 'require-acceptance', groupPluginCommand(pluginId), async (ctx) => {
    const enabled = parseBoolean(ctx.command.args[0]);
    if (enabled === undefined) {
      return { handled: true, text: ctx.t('official.onboarding-rules.usageRulesAcceptance') };
    }
    return toggle(ctx, runtime, { rules: { requireAcceptance: enabled } });
  });
  router.register('rules', 'acceptance-phrase', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { rules: { acceptancePhrase: commandText(ctx) } }));

  router.register('captcha', 'on', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { captcha: { enabled: true } }));
  router.register('captcha', 'off', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { captcha: { enabled: false } }));
  router.register('captcha', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.onboarding-rules.captchaStatus', {
        enabled: String(config.captcha.enabled),
        ttlSeconds: String(config.captcha.ttlSeconds),
        removeOnTimeout: String(config.captcha.removeOnTimeout)
      })
    };
  });

  router.register('joinpolicy', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.onboarding-rules.joinPolicyStatus', {
        autoApprove: String(config.membershipRequests.autoApprove),
        autoReject: String(config.membershipRequests.autoReject)
      })
    };
  });
  router.register('joinpolicy', 'autoapprove', groupPluginCommand(pluginId), async (ctx) => {
    const enabled = parseBoolean(ctx.command.args[0]);
    return enabled === undefined
      ? { handled: true, text: ctx.t('official.onboarding-rules.usageAutoApprove') }
      : toggle(ctx, runtime, { membershipRequests: { autoApprove: enabled } });
  });
  router.register('joinpolicy', 'autoreject', groupPluginCommand(pluginId), async (ctx) => {
    const enabled = parseBoolean(ctx.command.args[0]);
    return enabled === undefined
      ? { handled: true, text: ctx.t('official.onboarding-rules.usageAutoReject') }
      : toggle(ctx, runtime, { membershipRequests: { autoReject: enabled } });
  });

  router.register('probation', 'on', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { probation: { enabled: true } }));
  router.register('probation', 'off', groupPluginCommand(pluginId), async (ctx) => toggle(ctx, runtime, { probation: { enabled: false } }));
  router.register('probation', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseOnboardingConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.onboarding-rules.probationStatus', {
        enabled: String(config.probation.enabled),
        durationSeconds: String(config.probation.durationSeconds)
      })
    };
  });
}

async function toggle(ctx: CommandContext, runtime: ReturnType<typeof requireOfficialCommandRuntime>, patch: Record<string, unknown>) {
  await runtime.setConfig(requireScopeId(ctx), patch);
  return { handled: true, text: ctx.t('official.onboarding-rules.updated') };
}
