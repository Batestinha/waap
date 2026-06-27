import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { climbingGuideConfigSchema } from './config';
import { climbingGuideMessages } from './messages';

export const CLIMBING_GUIDE_PLUGIN_ID = 'official.climbing-guide';
export const CLIMBING_GUIDE_DATABASE = 'catalog';

export const CLIMBING_GUIDE_PERMISSIONS = {
  read: 'climbing-guide.read',
  import: 'climbing-guide.import',
  configure: 'climbing-guide.configure'
} as const;

export const climbingGuideDatabases = [{
  name: CLIMBING_GUIDE_DATABASE,
  engine: 'sqlite' as const,
  scope: 'botProfile' as const,
  migrations: 'migrations/catalog'
}];

export const climbingGuideManifest: PluginManifest = {
  pluginId: CLIMBING_GUIDE_PLUGIN_ID,
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.climbing-guide',
  descriptionKey: 'official.climbing-guide.description',
  defaultMessages: climbingGuideMessages,
  commands: [
    '/crag status',
    '/crag search',
    '/crag info',
    '/crag import',
    '/crag import-url',
    '/crag source',
    '/route search',
    '/route info',
    '/approach'
  ],
  eventSubscriptions: [],
  requiredPermissions: [
    CLIMBING_GUIDE_PERMISSIONS.read,
    CLIMBING_GUIDE_PERMISSIONS.import,
    CLIMBING_GUIDE_PERMISSIONS.configure
  ],
  requiredBotCapabilities: [],
  configSchema: climbingGuideConfigSchema,
  dangerousActions: [],
  backgroundJobs: [],
  dependencies: [],
  databases: climbingGuideDatabases,
  dataVersion: '1',
  assistant: {
    summary: 'Local and online-imported climbing catalog for crags, sectors, routes, boulders, locations, and approaches.',
    useCases: [
      'Search for crags, sectors, boulders, and routes from the bot-owned catalog.',
      'Return approach notes, access notes, grades, and coordinates when configured.',
      'Import catalog data from local JSON or an explicitly allowed online JSON source.'
    ],
    prerequisites: [
      'enabled=true in the target scope.',
      'The plugin must be installed so its catalog SQLite database migrations are applied.',
      'Imports require climbing-guide.import; reads require climbing-guide.read.'
    ],
    limitations: [
      'Online imports accept climbing-guide JSON documents; the plugin does not scrape guidebook websites.',
      'Imported data should only be used when the operator has rights to store it.'
    ],
    workflows: [
      {
        intent: 'crag_search',
        description: 'Search crags or show crag details.',
        commands: ['/crag search', '/crag info']
      },
      {
        intent: 'route_search',
        description: 'Search routes, boulders, or line details.',
        commands: ['/route search', '/route info']
      },
      {
        intent: 'approach_lookup',
        description: 'Show approach notes for catalog entries.',
        commands: ['/approach']
      },
      {
        intent: 'catalog_import',
        description: 'Import climbing-guide JSON from a pasted local document or an allowed URL.',
        commands: ['/crag import', '/crag import-url']
      }
    ]
  }
};
