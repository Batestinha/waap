import type { PluginManifest } from '../../../platform/pluginRuntime/manifest';
import { onboardingConfigSchema } from './config';
import { onboardingMessages } from './messages';

export const onboardingManifest: PluginManifest = {
  pluginId: 'official.onboarding-rules',
  kind: 'managed_group',
  version: '0.1.0',
  coreApiRange: '>=0.2.0',
  messageNamespace: 'official.onboarding-rules',
  descriptionKey: 'official.onboarding-rules.description',
  defaultMessages: onboardingMessages,
  commands: [
    '/welcome status',
    '/welcome set',
    '/welcome test',
    '/welcome on',
    '/welcome off',
    '/rules show',
    '/rules set',
    '/rules require-acceptance',
    '/rules acceptance-phrase',
    '/captcha on',
    '/captcha off',
    '/captcha status',
    '/joinpolicy status',
    '/joinpolicy autoapprove',
    '/joinpolicy autoreject',
    '/probation on',
    '/probation off',
    '/probation status'
  ],
  eventSubscriptions: ['message', 'participant.change', 'plugin.job'],
  requiredPermissions: ['plugin.configure'],
  requiredBotCapabilities: [],
  configSchema: onboardingConfigSchema,
  dangerousActions: [
    'group.removeParticipant',
    'group.approveMembershipRequest',
    'group.rejectMembershipRequest'
  ],
  backgroundJobs: ['captcha.timeout', 'probation.expire']
};
