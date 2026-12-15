import { useState } from 'react';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageChrome } from '../../components/PageSearch';
import { AutoComplete, Button, Form, Modal, Select, Space, Typography } from '@m3/ui';
import { Link, useSearchParams } from 'react-router-dom';
import { AI_ROUTING_API, type AiRoutingPreview, type TaskRoutePreview } from '../../../../aiRoutingContract';
import { isValidLocale } from '../../../../../i18n/locale';
import { withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AssistantAccountsPanel } from '../../builders/AssistantAccountsPanel';
import { AsyncBoundary } from '../../components/AsyncState';

const languageNames = new Intl.DisplayNames(undefined, { type: 'language' });
const languages = ['en', 'pt-PT', 'pt-BR', 'es', 'fr', 'de', 'it', 'nl', 'ja', 'zh', 'ar', 'hi'].map(value => ({
  value, label: `${languageNames.of(value)} (${value})`
}));
const titles = { conversations: 'Assistant conversations', translation: 'Translation', humour: 'Humour recognition', plugin: 'Plugin task' };
const languageRules = [{ validator: (_: unknown, value: string) => value && isValidLocale(value)
  ? Promise.resolve() : Promise.reject(new Error('Enter a language tag such as en or pt-PT.')) }];
const filter = (text: string, option?: { label: string; value: string }) =>
  Boolean(option && (option.label + ' ' + option.value).toLowerCase().includes(text.toLowerCase()));

/**
 * One task's route, read as an answer (USER 12-14: not a record): who answers it, what happens if that fails, and what
 * needs attention. What the task asked for and why this route was chosen are there on demand.
 */
function RouteResult({ row, availability }: { row: TaskRoutePreview; availability: boolean }) {
  const [first, ...fallbacks] = row.accounts;
  const unavailable = !first || /unavailable/i.test(row.status);
  const describe = (account: TaskRoutePreview['accounts'][number]) => `${account.label} · ${account.model}`;
  const compatible = availability && row.task === 'humour';
  const asked = row.declaration ? [
    `${row.declaration.tier} tier`,
    row.declaration.reasoning?.minimum ? `effort at least ${row.declaration.reasoning.minimum}` : '',
    row.declaration.reasoning?.preferred ? `prefers ${row.declaration.reasoning.preferred} effort` : '',
    `AI ${row.declaration.requirement}`
  ].filter(Boolean).join(', ') : '';
  return <li className="route" data-attention={unavailable ? 'error' : first?.cooling ? 'warning' : undefined}>
    <div className="route-main">
      <span className="route-task">{row.title ?? titles[row.task]}</span>
      {unavailable
        ? <span className="route-answer is-none">{row.status}{row.status === 'Stored wording' ? ': no model is used' : ''}</span>
        : <span className="route-answer">{compatible ? 'Can use ' : 'Answered by '}<strong>{first!.label}</strong> · {first!.model}
          {first!.effort ? <span className="route-soft"> · {first!.effort} effort</span> : null}
          {first!.locality === 'local' ? <span className="route-soft"> · on this server</span> : null}</span>}
      {!unavailable && fallbacks.length ? <details className="route-fallback">
        <summary>{compatible ? 'Other compatible accounts' : 'Fallback order'} ({fallbacks.length})</summary>
        <ol>{fallbacks.map((account, index) => <li key={index}>{describe(account)}</li>)}</ol>
      </details> : null}
      {first?.cooling ? <span className="route-attention">{first.label} is resting after errors; the next choice answers meanwhile.</span> : null}
      {unavailable ? <span className="route-attention">{row.reason}</span> : null}
    </div>
    {row.settings ? <Link className="route-settings" to={row.settings.href}>{row.settings.label}</Link> : null}
    <details className="route-why">
      <summary>Why this route</summary>
      {!unavailable ? <p>{row.reason}</p> : null}
      {asked ? <p>The task asks for {asked}.</p> : null}
      {row.accounts.length ? <ol className="route-chain">{row.accounts.map(account => <li key={account.id + '/' + account.model + '/' + account.effort}>
        {describe(account)}{account.servedTier ? ` · ${account.servedTier} tier` : ''}{account.effort ? ` · ${account.effort} effort` : ''} · {account.locality === 'local' ? 'local' : 'cloud'}{account.cooling ? ' · resting' : ''}
      </li>)}</ol> : null}
      {row.details?.length ? <dl className="route-details">{row.details.map(detail => <div key={detail.label}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl> : null}
    </details>
  </li>;
}

function RoutePreview(props: RoutedPageProps) {
  const [params, setParams] = useSearchParams();
  const [configOpen, setConfigOpen] = useState(false);
  const binding = params.get('previewBot') || '';
  const scopeId = params.get('scopeId') || '';
  const sourceLocale = params.get('sourceLocale') || 'en';
  const targetLocale = params.get('targetLocale') || 'pt-PT';
  const bots = props.runtimeContext.state?.bots ?? [];
  const scopes = useOptionalPageData<Array<{ id: string; name: string }>>(binding
    ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: binding }) : null, props.refreshKey, props.onAuthLost);
  const preview = useOptionalPageData<AiRoutingPreview>(withQueryParams(AI_ROUTING_API + '/preview',
    { runtimeBindingId: scopeId ? binding : null, scopeId, sourceLocale, targetLocale }), props.refreshKey, props.onAuthLost);
  function choose(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  }
  return <Space direction="vertical" size="middle" className="full-width">
    <PageChrome actions={<Button type="text" aria-label="Configure route preview" onClick={() => setConfigOpen(true)}>Configure</Button>} />
    {configOpen && <Modal title="Configure route preview" open footer={null} onCancel={() => setConfigOpen(false)}>
      <Space wrap>
        <Select showSearch allowClear aria-label="Preview bot" placeholder="Installation-wide" value={binding || undefined}
          style={{ minWidth: 180 }} loading={props.runtimeContext.loading} filterOption={filter}
          options={bots.map(bot => ({ label: bot.label, value: bot.runtimeBindingId }))}
          onChange={value => choose({ previewBot: value || '', scopeId: '' })} />
        {binding && <Select showSearch allowClear aria-label="Bot Profile for this preview" placeholder="Choose a Bot Profile" value={scopeId || undefined}
          loading={scopes.loading} style={{ minWidth: 210 }} filterOption={filter}
          options={(scopes.data ?? []).map(scope => ({ label: scope.name || scope.id, value: scope.id }))}
          onChange={value => choose({ scopeId: value || '' })} />}
      </Space>
      <Form key={sourceLocale + '/' + targetLocale} layout="vertical" initialValues={{ sourceLocale, targetLocale }} onFinish={values => { choose(values); setConfigOpen(false); }}>
        <Form.Item label="Translate from" name="sourceLocale" rules={languageRules}><AutoComplete aria-label="Source language" style={{ width: 150 }} popupMatchSelectWidth={270} options={languages} filterOption={filter} /></Form.Item>
        <Form.Item label="To" name="targetLocale" rules={languageRules}><AutoComplete aria-label="Target language" style={{ width: 150 }} popupMatchSelectWidth={270} options={languages} filterOption={filter} /></Form.Item>
        <Button htmlType="submit">Preview direction</Button>
      </Form>
    </Modal>}
    {binding && !scopeId && <Typography.Text type="secondary" role="status">Preview is installation-wide until you choose a Bot Profile.</Typography.Text>}
    {scopes.error && <Typography.Text type="danger">{scopes.error}</Typography.Text>}
    <AsyncBoundary state={preview}>{data => <Space direction="vertical" size="small" className="full-width">
      <Typography.Title level={4}>{data.scope?.name || 'Installation-wide availability'}</Typography.Title>
      <Typography.Text type="secondary">Routes for the next eligible request. Request size, sender quotas and provider health can affect the final choice.</Typography.Text>
      {data.scope && <Space wrap><Typography.Text>{data.scope.locality === 'local-only' ? 'Local AI only' : 'Local and cloud AI permitted'}</Typography.Text>
        <Link to={data.scope.settingsHref}>AI policy in the Bot Profile</Link></Space>}
      <ul className="routes">{data.routes.map(row => <RouteResult key={row.pluginId + '/' + (row.declaration?.id ?? row.task)} row={row} availability={!data.scope} />)}</ul>
    </Space>}</AsyncBoundary>
  </Space>;
}

export function AiRoutingPage(props: RoutedPageProps) {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab');
  const active = tab === 'accounts' || tab === 'usage' ? tab : 'preview';
  const show = (key: string) => { const next = new URLSearchParams(params); next.set('tab', key); setParams(next, { replace: true }); };
  return <div className="m-page">
    <PageViewSelector label="AI routing view" value={active} onChange={show} options={[
      { value: 'preview', label: 'Route preview' }, { value: 'accounts', label: 'Accounts' }, { value: 'usage', label: 'Usage' },
    ]} />
    {active === 'preview' ? <RoutePreview {...props} /> :
      <AssistantAccountsPanel key={active} refreshKey={props.refreshKey} view={active}
        {...(active === 'accounts' ? { onShowUsage: () => show('usage') } : {})} />}
  </div>;
}
