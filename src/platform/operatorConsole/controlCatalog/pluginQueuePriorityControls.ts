import { PLUGIN_QUEUE_PRIORITY_SETTING_KEY, pluginQueuePriorityPath } from '../../transport/pluginQueuePriority';
import { defineControl } from './define';
import type { ControlDescriptor } from './types';

/**
 * The operator's switch for a plugin that asks for queue priority (pluginQueuePriority.ts), per account and off by
 * default. Only plugins that declare it get one.
 */
export function pluginQueuePriorityDescriptors(manifest: {
  pluginId: string;
  name: string;
  queuePriority?: { reason: string } | undefined;
}): ControlDescriptor[] {
  if (!manifest.queuePriority) return [];
  return [defineControl({
    id: `runtime.transport.pluginQueuePriority.${manifest.pluginId}`,
    label: `${manifest.name}: skip the queue`,
    description: `${manifest.name} asks to skip this account’s pace: “${manifest.queuePriority.reason}” When this is on, `
      + 'what it sends and does never waits for the pace. It still counts, so the account’s other work waits longer to make up '
      + 'for it, and a WhatsApp rate-limit pause still stops it. Default: off.',
    plane: 'db-runtime-setting',
    domain: 'whatsapp-accounts-providers',
    section: 'Queue priority',
    order: 390,
    visibility: 'host',
    configurable: true,
    storage: { kind: 'runtime-setting', key: PLUGIN_QUEUE_PRIORITY_SETTING_KEY, path: pluginQueuePriorityPath(manifest.pluginId) },
    schema: { type: 'boolean' },
    ui: { widget: 'switch' },
    defaultValue: false,
    restartRequirement: 'NO_RESTART',
    dangerous: true,
    confirmation: {
      required: true,
      message: 'Work from this plugin will skip the pace. If it sends a lot, WhatsApp may see the account as automated and '
        + 'restrict it. Turn this on only for a plugin a person is waiting on, such as sign-in codes.'
    },
    sensitivity: { sensitive: false, redact: 'none' },
    relatedCommandIds: [],
    relatedActionIds: [],
    auditAction: 'operator_console.runtime_setting.update'
  })];
}
