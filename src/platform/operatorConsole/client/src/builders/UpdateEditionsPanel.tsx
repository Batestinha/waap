import { useEffect, useState } from 'react';
import { Alert, App, Button, Card, Popconfirm, Space, Switch, Typography } from 'antd';
import { api, errorMessage, withQueryParams } from '../api/client';
import { BuilderTokenTemplateInput } from '../components/GuidedBuilder';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

interface EditionPreview {
  revision: number;
  audience: number;
  body: string;
  suggestion: string;
  previewTemplate: string;
  latest: { edition: number; published_at: string; body: string } | null;
}

export function UpdateEditionsPanel(props: OperatorControlBuilderProps) {
  const { control, config, context, onConfigSaved } = props;
  const scopeId = String(context.scopeId ?? '');
  const url = control.descriptor.ui.builderEndpoints?.state;
  const endpoint = scopeId && url ? withQueryParams(url.replace(':scopeId', encodeURIComponent(scopeId)),
    { runtimeBindingId: String(context.runtimeBindingId ?? '') }) : '';
  return <Space direction="vertical" className="full-width">
    <Space><Switch aria-label={control.descriptor.label} checked={config.enabled === true}
      onChange={enabled => void onConfigSaved({ ...config, enabled }, undefined, { changedConfigPaths: ['enabled'] })} />
      {control.descriptor.label}</Space>
    {endpoint && config.enabled === true && <EditionEditor key={endpoint} endpoint={endpoint} />}
  </Space>;
}

function EditionEditor({ endpoint }: { endpoint: string }) {
  const { message } = App.useApp();
  const [state, setState] = useState<EditionPreview>();
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const accept = (data: EditionPreview) => {
    setState(data); setBody(data.body || data.suggestion); setError('');
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<EditionPreview>(endpoint, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) accept(data);
    }).catch(err => { if (!controller.signal.aborted) setError(errorMessage(err)); });
    return () => controller.abort();
  }, [endpoint, refresh]);
  const submit = async (operation: 'save' | 'dismiss' | 'publish') => {
    if (!state || busy) return;
    setBusy(true);
    try {
      const result = await api<EditionPreview>(endpoint, { method: 'POST',
        bodyJson: { operation, revision: state.revision, audience: state.audience, ...(operation !== 'dismiss' ? { body } : {}) } });
      accept(result);
      void message.success(operation === 'publish' ? 'Edition published.' : operation === 'save' ? 'Draft saved.' : 'Draft dismissed.');
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  };
  return <Card title="Updates" loading={!state && !error}>
    <Space direction="vertical" className="full-width">
      {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => setRefresh(n => n + 1)}>Reload draft</Button>} />}
      {state && <>
        {state.latest && <Typography.Text type="secondary">Latest edition {state.latest.edition} · {state.latest.published_at.slice(0, 10)}</Typography.Text>}
        {state.suggestion && state.suggestion !== body && <Alert type="info" message="Suggested changes" description={<span style={{ whiteSpace: 'pre-wrap' }}>{state.suggestion}</span>} />}
        <BuilderTokenTemplateInput label="Edition text" value={body} variables={[]} templateDialect="token-substitution-v1"
          placeholder="Write an update for members" multiline maxLength={3000} disabled={busy} onChange={setBody} />
        <Typography.Text strong>Member preview</Typography.Text>
        <Typography.Paragraph style={{ whiteSpace: 'pre-wrap' }}>{state.previewTemplate.replace('{body}', () => body)}</Typography.Paragraph>
        <Typography.Text>{state.audience} eligible private subscribers</Typography.Text>
        <Space wrap>
          <Button onClick={() => void submit('save')} disabled={busy || body.trim() === state.body}>Save draft</Button>
          <Popconfirm title="Dismiss this draft and its suggestions?" onConfirm={() => submit('dismiss')}>
            <Button disabled={busy || !(body || state.suggestion || state.body)}>Dismiss</Button>
          </Popconfirm>
          <Popconfirm title={`Publish this edition for members and queue ${state.audience} private deliveries?`}
            onConfirm={() => submit('publish')} okText="Publish">
            <Button type="primary" disabled={busy || !body.trim()}>Publish</Button>
          </Popconfirm>
        </Space>
      </>}
    </Space>
  </Card>;
}
