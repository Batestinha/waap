import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { registerCommunityPublisherCommands } from './commands';
import { createCommunityPublisherHooks } from './hooks';
import { communityPublisherManifest } from './manifest';

export const communityPublisherPlugin: BotPlugin = {
  manifest: communityPublisherManifest,
  registerCommands(context) {
    registerCommunityPublisherCommands(context);
  },
  registerHooks(context) {
    return createCommunityPublisherHooks(context);
  }
};

export default communityPublisherPlugin;
