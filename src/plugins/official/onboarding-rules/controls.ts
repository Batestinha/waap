import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';
import { newcomerGuideExposureModes } from './config';

const newcomerGuideDeliveryOptions = [
  { value: 'private', label: 'Private chat' },
  { value: 'group', label: 'Group chat' }
];

const newcomerGuideExposureOptions = newcomerGuideExposureModes.map((value) => ({
  value,
  label: value === 'available' ? 'All available' : value === 'selected' ? 'Selected only' : 'All except'
}));

const newcomerCommandOptions: ControlUiHint['dynamicOptions'] = {
  source: 'command-inventory',
  filter: { newcomerGuideEligible: true, includeDangerous: true }
};

const newcomerFamilyOptions: ControlUiHint['dynamicOptions'] = {
  source: 'command-families',
  filter: { newcomerGuideEligible: true, includeDangerous: true }
};

function control(path: string, label: string, description: string, order: number, schema: ControlSchemaMetadata, ui: ControlUiHint): ControlDescriptor {
  return defineControl({
    id: `plugin.official.onboarding-rules.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Onboarding Rules',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.onboarding-rules', path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/welcome config', '/rules config', '/captcha config', '/joinpolicy config', '/probation config'],
    relatedActionIds: []
  });
}

export const onboardingRulesControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable onboarding automation in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('welcome.enabled', 'Welcome message', 'Send a welcome message to new participants.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('welcome.message', 'Welcome text', 'Template for the welcome message.', 30, { type: 'string' }, { widget: 'text' }),
  control('rules.enabled', 'Rules', 'Expose group rules.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('rules.text', 'Rules text', 'Rules text shown to members.', 50, { type: 'string' }, { widget: 'text' }),
  control('rules.requireAcceptance', 'Require acceptance', 'Require new members to accept rules.', 60, { type: 'boolean' }, { widget: 'toggle' }),
  control('rules.acceptancePhrase', 'Acceptance phrase', 'Phrase members must send to accept rules.', 70, { type: 'string' }, { widget: 'text' }),
  control('captcha.enabled', 'Captcha', 'Enable join captcha.', 80, { type: 'boolean' }, { widget: 'toggle' }),
  control('captcha.ttlSeconds', 'Captcha TTL', 'Seconds before captcha expires.', 90, { type: 'number', unit: 'seconds', min: 1, max: 86400 }, { widget: 'duration' }),
  control('captcha.removeOnTimeout', 'Remove on timeout', 'Remove users who miss captcha timeout.', 100, { type: 'boolean' }, { widget: 'toggle' }),
  control('probation.enabled', 'Probation', 'Enable probation for new members.', 110, { type: 'boolean' }, { widget: 'toggle' }),
  control('probation.durationSeconds', 'Probation duration', 'Seconds a new member remains on probation.', 120, { type: 'number', unit: 'seconds', min: 1, max: 2592000 }, { widget: 'duration' }),
  control('newcomerGuide.enabled', 'Newcomer guide', 'Send new members a scoped guide of commands they can use.', 130, { type: 'boolean' }, { widget: 'toggle' }),
  control('newcomerGuide.delivery', 'Guide delivery', 'Where to send the newcomer guide.', 140, { type: 'enum', enum: newcomerGuideDeliveryOptions }, { widget: 'segmented', options: newcomerGuideDeliveryOptions }),
  control('newcomerGuide.maxEntries', 'Guide command limit', 'Maximum command entries to include in the newcomer guide.', 150, { type: 'number', unit: 'items', min: 1, max: 50 }, { widget: 'number' }),
  control('newcomerGuide.exposureMode', 'Guide exposure', 'Choose whether the guide lists all available commands, only selected commands, or all except selected commands.', 160, { type: 'enum', enum: newcomerGuideExposureOptions }, { widget: 'segmented', options: newcomerGuideExposureOptions }),
  control('newcomerGuide.includeCommands', 'Included guide commands', 'Commands allowed in the newcomer guide when guide exposure is selected only.', 170, { type: 'array', items: { type: 'string' } }, { widget: 'tags', dynamicOptions: newcomerCommandOptions }),
  control('newcomerGuide.excludeCommands', 'Excluded guide commands', 'Commands removed from the newcomer guide when guide exposure is all except.', 180, { type: 'array', items: { type: 'string' } }, { widget: 'tags', dynamicOptions: newcomerCommandOptions }),
  control('newcomerGuide.includeFamilies', 'Included guide families', 'Command help families allowed in the newcomer guide when guide exposure is selected only.', 190, { type: 'array', items: { type: 'string' } }, { widget: 'tags', dynamicOptions: newcomerFamilyOptions }),
  control('newcomerGuide.excludeFamilies', 'Excluded guide families', 'Command help families removed from the newcomer guide when guide exposure is all except.', 200, { type: 'array', items: { type: 'string' } }, { widget: 'tags', dynamicOptions: newcomerFamilyOptions }),
  control('newcomerGuide.includeDangerous', 'Show dangerous commands', 'Allow dangerous commands to appear in the newcomer guide after permission and capability checks pass.', 210, { type: 'boolean' }, { widget: 'toggle' }),
  control('membershipRequests.autoApprove', 'Auto approve requests', 'Automatically approve membership requests.', 220, { type: 'boolean' }, { widget: 'toggle' }),
  control('membershipRequests.autoReject', 'Auto reject requests', 'Automatically reject membership requests.', 230, { type: 'boolean' }, { widget: 'toggle' }),
  control('membershipRequests.rejectKnownBlocked', 'Reject blocked users', 'Reject users previously blocked by onboarding policy.', 240, { type: 'boolean' }, { widget: 'toggle' }),
  control('joinLog.enabled', 'Join log', 'Log join events for this scope.', 250, { type: 'boolean' }, { widget: 'toggle' })
];
