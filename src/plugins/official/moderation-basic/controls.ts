import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

const policy = ['off', 'audit', 'warn', 'delete', 'delete-and-warn', 'remove-after-warning-limit'] as const;

function options(values: readonly string[]) {
  return values.map((value) => ({ value, label: value.replace(/-/g, ' ') }));
}

function control(path: string, label: string, description: string, order: number, schema: ControlSchemaMetadata, ui: ControlUiHint): ControlDescriptor {
  return defineControl({
    id: `plugin.official.moderation-basic.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Moderation Basic',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.moderation-basic', path },
    schema,
    ui: { helpText: description, ...ui },
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/mod config'],
    relatedActionIds: []
  });
}

export const moderationBasicControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable basic moderation in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('dryRun', 'Dry run', 'Evaluate moderation actions without applying them.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('linkPolicy', 'Link policy', 'Action for disallowed links.', 30, { type: 'enum', enum: options(policy) }, { widget: 'select' }),
  control('allowedDomains', 'Allowed domains', 'Domains exempt from link moderation.', 40, { type: 'array', items: { type: 'string' } }, { widget: 'tags' }),
  control('blockedDomains', 'Blocked domains', 'Domains blocked by link moderation.', 50, { type: 'array', items: { type: 'string' } }, { widget: 'tags' }),
  control('bannedPhrases', 'Banned phrases', 'Phrases matched by text moderation.', 60, { type: 'array', items: { type: 'string' } }, { widget: 'tags' }),
  control('bannedPhrasePolicy', 'Banned phrase policy', 'Action for banned phrase matches.', 70, { type: 'enum', enum: options(policy) }, { widget: 'select' }),
  control('flood.enabled', 'Flood detection', 'Enable flood detection.', 80, { type: 'boolean' }, { widget: 'toggle' }),
  control('flood.maxMessages', 'Flood max messages', 'Maximum messages in the flood window.', 90, { type: 'number', unit: 'items', min: 1, max: 1000 }, { widget: 'number' }),
  control('flood.windowSeconds', 'Flood window', 'Flood detection window in seconds.', 100, { type: 'number', unit: 'seconds', min: 1, max: 86400 }, { widget: 'duration' }),
  control('flood.policy', 'Flood policy', 'Action when flood detection triggers.', 110, { type: 'enum', enum: options(['audit', 'warn', 'lock', 'remove-after-warning-limit']) }, { widget: 'select' }),
  control('mediaPolicy', 'Media policy', 'Media allowed in moderated groups.', 120, { type: 'enum', enum: options(['allow', 'block-stickers', 'block-all-media']) }, { widget: 'segmented' }),
  control('mediaViolationPolicy', 'Media violation policy', 'Action for media policy violations.', 130, { type: 'enum', enum: options(['audit', 'warn', 'delete', 'delete-and-warn']) }, { widget: 'select' }),
  control('warningLimit', 'Warning limit', 'Warnings before escalation.', 140, { type: 'number', unit: 'items', min: 1, max: 1000 }, { widget: 'number' }),
  control('warningTtlDays', 'Warning TTL', 'Days before warnings expire.', 150, { type: 'number', unit: 'days', min: 1, max: 3650 }, { widget: 'number' }),
  control('raid.enabled', 'Raid detection', 'Enable raid join detection.', 160, { type: 'boolean' }, { widget: 'toggle' }),
  control('raid.maxJoins', 'Raid max joins', 'Maximum joins in the raid window.', 170, { type: 'number', unit: 'items', min: 1, max: 1000 }, { widget: 'number' }),
  control('raid.windowSeconds', 'Raid window', 'Raid detection window in seconds.', 180, { type: 'number', unit: 'seconds', min: 1, max: 86400 }, { widget: 'duration' }),
  control('raid.lockDurationSeconds', 'Raid lock duration', 'How long to lock during raid response.', 190, { type: 'number', unit: 'seconds', min: 1, max: 604800 }, { widget: 'duration' }),
  control('raid.revokeInvite', 'Revoke invite on raid', 'Revoke group invite link during raid response.', 200, { type: 'boolean' }, { widget: 'toggle' }),
  control('notifyAdmins', 'Notify admins', 'Notify admins about moderation events.', 210, { type: 'boolean' }, { widget: 'toggle' })
];
