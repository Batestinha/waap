import type { AssistantAuditRecord } from '../../../platform/nlAssistant';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';

export function assistantAuditRecordToPluginAction(record: AssistantAuditRecord): PluginAction {
  return {
    type: 'audit.record',
    action: record.action,
    ...(record.targetJson ? { targetJson: record.targetJson } : {}),
    ...(record.metadataJson ? { metadataJson: record.metadataJson } : {})
  };
}

export function assistantAuditRecordsToPluginActions(records: AssistantAuditRecord[]): PluginAction[] {
  return records.map(assistantAuditRecordToPluginAction);
}

