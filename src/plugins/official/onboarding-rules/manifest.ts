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
  backgroundJobs: ['captcha.timeout', 'probation.expire'],
  cancellation: { workflows: [] },
  assistant: {
    summary: 'Onboarding automation for welcome messages, rules acceptance, captcha checks, join request policy, and probation windows.',
    useCases: [
      'Explain which onboarding gates are enabled for the current scope.',
      'Help configure welcome text, rules, captcha, join request policy, and probation behavior.',
      'Describe which onboarding actions may remove or approve members.'
    ],
    prerequisites: [
      'The plugin must be enabled in the target scope.',
      'Removal and membership request decisions require the bot capability for those WhatsApp operations.'
    ],
    workflows: [
      {
        intent: 'welcome_configure',
        description: 'View, test, enable, disable, or update welcome messaging.',
        commands: ['/welcome status', '/welcome test', '/welcome on', '/welcome off', '/welcome set']
      },
      {
        intent: 'rules_configure',
        description: 'Show or update rules text and rules acceptance requirements.',
        commands: ['/rules show', '/rules set', '/rules require-acceptance', '/rules acceptance-phrase']
      },
      {
        intent: 'captcha_configure',
        description: 'Enable, disable, or inspect captcha onboarding.',
        commands: ['/captcha on', '/captcha off', '/captcha status']
      },
      {
        intent: 'join_policy_configure',
        description: 'Inspect or change membership request auto-approval and auto-rejection behavior.',
        commands: ['/joinpolicy status', '/joinpolicy autoapprove', '/joinpolicy autoreject']
      },
      {
        intent: 'probation_configure',
        description: 'Enable, disable, or inspect new-member probation behavior.',
        commands: ['/probation on', '/probation off', '/probation status']
      }
    ]
  }
};
