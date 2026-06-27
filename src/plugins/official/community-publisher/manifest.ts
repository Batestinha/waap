import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { publisherConfigSchema } from './config';
import { publisherMessages } from './messages';
import { PUBLISHER_OUTING_CLEANUP_JOB, PUBLISHER_POLL_CLOSE_JOB } from './pollStore';

export const COMMUNITY_PUBLISHER_PLUGIN_ID = 'official.community-publisher';

export const COMMUNITY_PUBLISHER_PERMISSIONS = {
  configure: 'community-publisher.configure',
  delegate: 'community-publisher.delegate',
  publishPoll: 'community-publisher.publish.poll',
  publishEvent: 'community-publisher.publish.event',
  publishText: 'community-publisher.publish.text'
} as const;

export type CommunityPublisherCapability = 'poll' | 'event' | 'text';

export const COMMUNITY_PUBLISHER_CAPABILITIES: readonly CommunityPublisherCapability[] = [
  'poll',
  'event',
  'text'
];

export const communityPublisherManifest: PluginManifest = {
  pluginId: COMMUNITY_PUBLISHER_PLUGIN_ID,
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.community-publisher',
  descriptionKey: 'official.community-publisher.description',
  defaultMessages: publisherMessages,
  commands: [
    '/pub status',
    '/pub config',
    '/pub allow',
    '/pub revoke',
    '/pub list',
    '/poll',
    '/publish event',
    '/publish text'
  ],
  eventSubscriptions: ['message', 'plugin.job'],
  requiredPermissions: [
    COMMUNITY_PUBLISHER_PERMISSIONS.configure,
    COMMUNITY_PUBLISHER_PERMISSIONS.delegate,
    COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll,
    COMMUNITY_PUBLISHER_PERMISSIONS.publishEvent,
    COMMUNITY_PUBLISHER_PERMISSIONS.publishText
  ],
  requiredBotCapabilities: [],
  configSchema: publisherConfigSchema,
  dangerousActions: [],
  backgroundJobs: [PUBLISHER_POLL_CLOSE_JOB, PUBLISHER_OUTING_CLEANUP_JOB],
  assistant: {
    summary: 'Delegated publishing into a configured announcement group for text announcements, scheduled events, and guided poll drafts.',
    useCases: [
      'Let scoped delegates publish announcements without broad bot administration access.',
      'Start a private guided poll draft and publish it to the configured announcement group after confirmation.',
      'Create outing groups from poll attendees when the poll draft marks an attending option.'
    ],
    prerequisites: [
      'enabled=true in the target scope.',
      'announcementGroupWid must be configured.',
      'The caller needs the matching scoped publish permission for poll, event, or text.'
    ],
    limitations: [
      '/poll starts a guided private draft; it is not a one-shot poll command with all poll details in the first message.',
      'There is no /publish poll command registered by this plugin.'
    ],
    workflows: [
      {
        intent: 'publish_poll',
        description: 'Start a guided poll draft. The bot asks for question, options, deadline, outing details, and confirmation before publishing.',
        commands: ['/poll']
      },
      {
        intent: 'publish_event',
        description: 'Publish a scheduled event into the configured announcement group.',
        commands: ['/publish event']
      },
      {
        intent: 'publish_text',
        description: 'Publish attributed text into the configured announcement group.',
        commands: ['/publish text']
      },
      {
        intent: 'delegate_publishers',
        description: 'Grant, revoke, and list scoped publish permissions for community publisher delegates.',
        commands: ['/pub allow', '/pub revoke', '/pub list']
      }
    ]
  }
};

export function permissionForCapability(capability: CommunityPublisherCapability): string {
  switch (capability) {
    case 'poll':
      return COMMUNITY_PUBLISHER_PERMISSIONS.publishPoll;
    case 'event':
      return COMMUNITY_PUBLISHER_PERMISSIONS.publishEvent;
    case 'text':
      return COMMUNITY_PUBLISHER_PERMISSIONS.publishText;
  }
}
