import type { MessageCatalog } from '../../../platform/i18n';

export const onboardingMessages: MessageCatalog = {
  'official.onboarding-rules.description': 'Welcome, rules, captcha, and probation onboarding.',
  'official.onboarding-rules.help.family': 'Onboarding',
  'official.onboarding-rules.help.command': 'Manage welcome, rules, captcha, and join policy settings.',
  'official.onboarding-rules.updated': 'Onboarding setting updated.',
  'official.onboarding-rules.status': 'Onboarding enabled={enabled}, welcome={welcome}, rules={rules}, captcha={captcha}, probation={probation}.',
  'official.onboarding-rules.accepted': 'Rules accepted. Welcome.',
  'official.onboarding-rules.captchaPassed': 'Captcha passed. Welcome.',
  'official.onboarding-rules.captchaFailed': 'Captcha did not match. Please try again.',
  'official.onboarding-rules.noRules': 'No rules configured.',
  'official.onboarding-rules.usageRulesAcceptance': 'Usage: /rules require-acceptance on|off',
  'official.onboarding-rules.captchaStatus': 'captcha={enabled} ttl={ttlSeconds} removeOnTimeout={removeOnTimeout}',
  'official.onboarding-rules.joinPolicyStatus': 'autoApprove={autoApprove} autoReject={autoReject}',
  'official.onboarding-rules.usageAutoApprove': 'Usage: /joinpolicy autoapprove on|off',
  'official.onboarding-rules.usageAutoReject': 'Usage: /joinpolicy autoreject on|off',
  'official.onboarding-rules.probationStatus': 'probation={enabled} durationSeconds={durationSeconds}',
  'official.onboarding-rules.captchaPrompt': 'Captcha for {user}: reply with {answer}',
  'official.onboarding-rules.newcomerGuideIntro': 'Here are the things I can help with in this group:'
};
