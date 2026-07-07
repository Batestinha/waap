import type { BotPlugin } from '../../../platform/pluginRuntime/types';
import { createArchiveHistoryOnJoinHooks } from './hooks';
import { archiveHistoryOnJoinManifest } from './manifest';

export const archiveHistoryOnJoinPlugin: BotPlugin = {
  manifest: archiveHistoryOnJoinManifest,
  registerHooks: createArchiveHistoryOnJoinHooks
};

export default archiveHistoryOnJoinPlugin;
