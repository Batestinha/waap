import { Select, Space, Typography } from '@m3/ui';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AI_ROUTING_PATH } from '../../../aiRoutingContract';
import { withQueryParams } from '../api/client';
import { asRecord, stringValue } from '../components/value';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

export function AssistantReplyMode(props: OperatorControlBuilderProps) {
  const [saving, setSaving] = useState(false);
  const model = asRecord(props.config.model);
  // Older scopes store the name of the provider in this field.
  const value = (model.provider ?? props.control.effectiveValue ?? 'deterministic') === 'deterministic' ? 'deterministic' : 'accounts';
  async function save(provider: string) {
    setSaving(true);
    try {
      await props.onConfigSaved({ ...props.config, model: { ...model, provider } }, 'Reply mode saved.', { changedConfigPaths: ['model.provider'] });
    } catch {
      // The settings editor reports save conflicts and keeps the previous value.
    } finally { setSaving(false); }
  }
  return <Space wrap>
    <label htmlFor="assistant-reply-mode"><Typography.Text strong>Reply mode</Typography.Text></label>
    <Select id="assistant-reply-mode" value={value} disabled={saving || !props.control.descriptor.configurable}
      options={[{ value: 'deterministic', label: 'Deterministic replies' }, { value: 'accounts', label: 'Routed AI' }]}
      onChange={provider => void save(provider)} style={{ minWidth: 180 }} />
    <Link to={withQueryParams(AI_ROUTING_PATH, { tab: 'preview', previewBot: stringValue(props.context.runtimeBindingId),
      scopeId: stringValue(props.context.scopeId) })}>Open AI Routing</Link>
  </Space>;
}
