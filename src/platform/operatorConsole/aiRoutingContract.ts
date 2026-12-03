import type { AiModelTier, PluginAiTask } from '../../../packages/plugin-sdk/src/ai';

export const AI_ROUTING_PATH = '/settings/ai-routing';
export const AI_ROUTING_API = '/api/v1/operator-console/ai-routing';
export const AI_ACCOUNTS_API = AI_ROUTING_API + '/accounts';

export interface PreviewAccount {
  id: string;
  label: string;
  model: string;
  locality: 'local' | 'cloud';
  cooling: boolean;
  servedTier?: AiModelTier;
  effort?: string;
}

export interface TaskRoutePreview {
  task: 'conversations' | 'translation' | 'humour' | 'plugin';
  declaration?: PluginAiTask;
  pluginId?: string;
  title?: string;
  status: string;
  reason: string;
  accounts: PreviewAccount[];
  details?: Array<{ label: string; value: string }>;
  settings?: { label: string; href: string };
}

export interface AiRoutingPreview {
  scope: { name: string; locality: 'any' | 'local-only'; settingsHref: string } | null;
  sourceLocale: string;
  targetLocale: string;
  routes: TaskRoutePreview[];
}
