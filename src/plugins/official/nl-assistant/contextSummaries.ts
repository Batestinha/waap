import {
  parseAssistantConfig,
  summarizeUnknownPluginConfig,
  type AssistantPluginConfigSummary,
  type AssistantPluginConfigSummarizer
} from '../../../platform/nlAssistant';
import { parseInsightsConfig } from '../insights/config';
import { parseModerationConfig } from '../moderation-basic/config';
import { parseOnboardingConfig } from '../onboarding-rules/config';
import { parseSchedulerConfig } from '../scheduler-announcements/config';

export const summarizeOfficialPluginConfig: AssistantPluginConfigSummarizer = ({ pluginId, config }) => {
  switch (pluginId) {
    case 'official.nl-assistant':
      return summarizeAssistantConfig(config);
    case 'official.moderation-basic':
      return summarizeModerationConfig(config);
    case 'official.onboarding-rules':
      return summarizeOnboardingConfig(config);
    case 'official.scheduler-announcements':
      return summarizeSchedulerConfig(config);
    case 'official.insights':
      return summarizeInsightsConfig(config);
    default:
      return summarizeUnknownPluginConfig(config);
  }
};

function summarizeAssistantConfig(rawConfig: Record<string, unknown>): AssistantPluginConfigSummary {
  const config = parseAssistantConfig(rawConfig);
  return {
    flags: {
      enabled: config.enabled,
      respondToMentions: config.respondToMentions,
      advisoryOnly: config.advisoryOnly,
      requireConfirmation: config.requireConfirmation,
      allowCommandExecution: config.allowCommandExecution,
      provider: config.model.provider
    },
    summary: [
      `enabled=${config.enabled}`,
      `respondToMentions=${config.respondToMentions}`,
      `advisoryOnly=${config.advisoryOnly}`,
      `requireConfirmation=${config.requireConfirmation}`,
      `allowCommandExecution=${config.allowCommandExecution}`,
      `provider=${config.model.provider}`
    ]
  };
}

function summarizeModerationConfig(rawConfig: Record<string, unknown>): AssistantPluginConfigSummary {
  const config = parseModerationConfig(rawConfig);
  return {
    flags: {
      enabled: config.enabled,
      dryRun: config.dryRun,
      linkPolicy: config.linkPolicy,
      bannedPhrasePolicy: config.bannedPhrasePolicy,
      floodEnabled: config.flood.enabled,
      raidEnabled: config.raid.enabled,
      raidRevokeInvite: config.raid.revokeInvite
    },
    summary: [
      `enabled=${config.enabled}`,
      `dryRun=${config.dryRun}`,
      `linkPolicy=${config.linkPolicy}`,
      `bannedPhrasePolicy=${config.bannedPhrasePolicy}`,
      `flood=${config.flood.enabled}`,
      `raid=${config.raid.enabled}`,
      `raidRevokeInvite=${config.raid.revokeInvite}`
    ]
  };
}

function summarizeOnboardingConfig(rawConfig: Record<string, unknown>): AssistantPluginConfigSummary {
  const config = parseOnboardingConfig(rawConfig);
  return {
    flags: {
      enabled: config.enabled,
      welcomeEnabled: config.welcome.enabled,
      rulesEnabled: config.rules.enabled,
      requireAcceptance: config.rules.requireAcceptance,
      captchaEnabled: config.captcha.enabled,
      removeOnTimeout: config.captcha.removeOnTimeout,
      probationEnabled: config.probation.enabled,
      membershipAutoApprove: config.membershipRequests.autoApprove,
      membershipAutoReject: config.membershipRequests.autoReject
    },
    summary: [
      `enabled=${config.enabled}`,
      `welcome=${config.welcome.enabled}`,
      `rules=${config.rules.enabled}`,
      `requireAcceptance=${config.rules.requireAcceptance}`,
      `captcha=${config.captcha.enabled}`,
      `probation=${config.probation.enabled}`,
      `membershipAutoApprove=${config.membershipRequests.autoApprove}`,
      `membershipAutoReject=${config.membershipRequests.autoReject}`
    ]
  };
}

function summarizeSchedulerConfig(rawConfig: Record<string, unknown>): AssistantPluginConfigSummary {
  const config = parseSchedulerConfig(rawConfig);
  return {
    flags: {
      enabled: config.enabled,
      quietHoursEnabled: config.quietHours.enabled,
      quietHoursLockGroup: config.quietHours.lockGroup,
      timezone: config.timezone
    },
    summary: [
      `enabled=${config.enabled}`,
      `quietHours=${config.quietHours.enabled}`,
      `quietHoursLockGroup=${config.quietHours.lockGroup}`,
      `timezone=${config.timezone}`
    ]
  };
}

function summarizeInsightsConfig(rawConfig: Record<string, unknown>): AssistantPluginConfigSummary {
  const config = parseInsightsConfig(rawConfig);
  return {
    flags: {
      enabled: config.enabled,
      collectMessages: config.collect.messages,
      collectParticipants: config.collect.participants,
      perUserActivity: config.collect.perUserActivity,
      weeklyReports: config.reports.weeklyEnabled
    },
    summary: [
      `enabled=${config.enabled}`,
      `collectMessages=${config.collect.messages}`,
      `collectParticipants=${config.collect.participants}`,
      `perUserActivity=${config.collect.perUserActivity}`,
      `weeklyReports=${config.reports.weeklyEnabled}`
    ]
  };
}

