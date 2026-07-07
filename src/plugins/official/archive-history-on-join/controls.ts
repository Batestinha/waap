import { defineControl } from '../../../platform/operatorConsole/controlCatalog/define';
import type { ControlDescriptor, ControlSchemaMetadata, ControlUiHint } from '../../../platform/operatorConsole/controlCatalog/types';
import { DEFAULT_ARCHIVE_HISTORY_MAX_DOCUMENT_BYTES, MAX_ARCHIVE_HISTORY_DOCUMENT_BYTES } from './config';

function control(
  path: string,
  label: string,
  description: string,
  order: number,
  schema: ControlSchemaMetadata,
  ui: ControlUiHint,
  defaultValue?: unknown
): ControlDescriptor {
  return defineControl({
    id: `plugin.official.archive-history-on-join.${path}`,
    label,
    description,
    plane: 'plugin-scope-config',
    domain: 'official-plugin-settings',
    section: 'Archive History On Join',
    order,
    visibility: 'bot_admin',
    configurable: true,
    storage: { kind: 'plugin-scope-config', pluginId: 'official.archive-history-on-join', path },
    schema,
    ui,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    restartRequirement: 'NO_RESTART',
    dangerous: false,
    sensitivity: { sensitive: false, redact: 'none' },
    auditAction: 'operator_console.plugin_config.update',
    relatedCommandIds: [],
    relatedActionIds: []
  });
}

export const archiveHistoryOnJoinControls: ControlDescriptor[] = [
  control('enabled', 'Enabled', 'Send existing archived group history to new members.', 10, { type: 'boolean' }, { widget: 'toggle' }, false),
  control('sendOnJoin', 'Direct joins', 'Send history when WhatsApp reports a direct join.', 20, { type: 'boolean' }, { widget: 'toggle' }, true),
  control('sendOnAdd', 'Admin-added members', 'Send history when a member is added by an admin.', 30, { type: 'boolean' }, { widget: 'toggle' }, true),
  control('sendOnApproval', 'Approved requests', 'Send history after an admin approves a membership request.', 40, { type: 'boolean' }, { widget: 'toggle' }, true),
  control('introText', 'Intro text', 'Private message sent before the archive document. Leave blank to send only the document.', 50, { type: 'string' }, { widget: 'text' }),
  control(
    'maxDocumentBytes',
    'Max document size',
    'Skip sending when the generated HTML document is larger than this limit.',
    60,
    { type: 'number', unit: 'bytes', min: 1024, max: MAX_ARCHIVE_HISTORY_DOCUMENT_BYTES },
    { widget: 'number' },
    DEFAULT_ARCHIVE_HISTORY_MAX_DOCUMENT_BYTES
  ),
  control(
    'dedupeTtlSeconds',
    'Dedupe TTL',
    'Seconds to suppress duplicate delivery for the same scope, group, and user.',
    70,
    { type: 'number', unit: 'seconds', min: 1, max: 2_592_000 },
    { widget: 'duration' },
    86_400
  )
];
