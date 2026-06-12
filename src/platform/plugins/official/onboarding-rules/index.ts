import type { BotPlugin } from '../../types';
import { registerOnboardingCommands } from './commands';
import { createOnboardingHooks } from './hooks';
import { onboardingManifest } from './manifest';

export const onboardingRulesPlugin: BotPlugin = {
  manifest: onboardingManifest,
  registerCommands: registerOnboardingCommands,
  registerHooks: createOnboardingHooks
};

export default onboardingRulesPlugin;
