import { defineControl } from './define';
import type { ControlDescriptor } from './types';

/** Host-owned control metadata; installed package manifests remain immutable. */
export function messageCatalogControl(namespace: string, pluginId?: string): ControlDescriptor {
  return defineControl({
    id: pluginId ? `plugin.${pluginId}.botMessages` : 'runtime.messages.core',
    label: 'Bot messages', description: pluginId ? 'Custom replies appear as written in every language.' : 'Edit bot replies and automatically maintain their translations.',
    plane: pluginId ? 'plugin-profile-config' : 'db-runtime-setting', domain: 'bot-messages', section: 'Messages', order: 900,
    visibility: 'bot_admin', configurable: true,
    storage: { kind: 'message-catalog', namespace, ...(pluginId ? { pluginId } : {}) },
    schema: { type: 'object' }, ui: { widget: 'builder', builderId: 'generic.message-catalog.v1',
      helpText: 'Saved source wording and translations. Updates preserve your changes.' },
    sensitivity: { sensitive: false, redact: 'none' }, relatedCommandIds: [], relatedActionIds: [],
    restartRequirement: 'NO_RESTART', dangerous: false, auditAction: 'operator_console.messages.update'
  });
}
