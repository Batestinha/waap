import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';

function optionValues(values: readonly string[]) {
  return values.map((value) => ({ value, label: value.replace(/-/g, ' ') }));
}

function control(
  path: string,
  label: string,
  description: string,
  order: number,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  sensitive = false
): ControlDescriptor {
  return defineControl({
    id: `plugin.official.nl-assistant.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Natural Language Assistant',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.nl-assistant', path },
    schema,
    ui,
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: sensitive ? { sensitive: true, redact: 'configured-state' } : { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: ['/assistant config', '/assistant quota'],
    relatedActionIds: []
  });
}

export const nlAssistantControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Enable the assistant in this scope.', 10, { type: 'boolean' }, { widget: 'toggle' }),
  control('respondToMentions', 'Respond to mentions', 'Respond when mentioned in group chat.', 20, { type: 'boolean' }, { widget: 'toggle' }),
  control('advisoryOnly', 'Advisory only', 'Return advice instead of executing changes directly.', 30, { type: 'boolean' }, { widget: 'toggle' }),
  control('requireConfirmation', 'Require confirmation', 'Require explicit confirmation before proposed commands execute.', 40, { type: 'boolean' }, { widget: 'toggle' }),
  control('allowCommandExecution', 'Allow command execution', 'Permit assistant to execute eligible bot-admin commands.', 50, { type: 'boolean' }, { widget: 'toggle' }),
  control('model.provider', 'Model provider', 'Assistant model provider.', 60, { type: 'enum', enum: optionValues(['deterministic', 'openai']) }, { widget: 'segmented' }),
  control('model.name', 'Model name', 'Provider model name.', 70, { type: 'string' }, { widget: 'text' }),
  control('model.reasoningEffort', 'Reasoning effort', 'Reasoning effort hint for providers that support it.', 80, { type: 'enum', enum: optionValues(['minimal', 'low', 'medium', 'high']) }, { widget: 'select' }),
  control('model.apiKeyEnv', 'API key env', 'Environment variable name containing the provider API key.', 90, { type: 'secret' }, { widget: 'secret' }, true),
  control('model.endpoint', 'Endpoint', 'Provider API endpoint URL.', 100, { type: 'string', format: 'url' }, { widget: 'url' }),
  control('maxQuestionLength', 'Max question length', 'Maximum accepted question length.', 110, { type: 'number', unit: 'items', min: 1, max: 4000 }, { widget: 'number' }),
  control('quota.enabled', 'Quota enabled', 'Enable assistant quota controls.', 120, { type: 'boolean' }, { widget: 'toggle' }),
  control('quota.mode', 'Quota mode', 'Quota enforcement mode.', 130, { type: 'enum', enum: optionValues(['enforce', 'audit']) }, { widget: 'segmented' }),
  control('quota.accountDailyLimit', 'Account daily limit', 'Daily assistant requests per account.', 140, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('quota.accountMonthlyLimit', 'Account monthly limit', 'Monthly assistant requests per account.', 150, { type: 'number', unit: 'items', min: 0, max: 10000000 }, { widget: 'number' }),
  control('quota.scopeDailyLimit', 'Scope daily limit', 'Daily assistant requests per scope. Empty disables scope cap.', 160, { type: 'number', unit: 'items', min: 0, max: 1000000 }, { widget: 'number' }),
  control('audit.storeQuestionText', 'Store question text', 'Store assistant question text for audit. This has privacy impact.', 170, { type: 'boolean' }, { widget: 'toggle' })
];
