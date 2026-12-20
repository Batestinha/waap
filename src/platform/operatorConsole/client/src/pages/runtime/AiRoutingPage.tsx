import { Field, SuggestionInput, Button, Form, DialogPanel, ComboBox, Space, BodyText } from "#ui";
import { useState } from 'react';
import { PageViewSelector } from '../../components/PageViewSelector';
import { PageChrome } from '../../components/PageSearch';

import { Link, useSearchParams } from 'react-router-dom';
import { AI_ROUTING_API, type AiRoutingPreview, type TaskRoutePreview } from '../../../../aiRoutingContract';
import { isValidLocale } from '../../../../../i18n/locale';
import { withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AssistantAccountsPanel } from '../../builders/AssistantAccountsPanel';
import { AsyncBoundary } from '../../components/AsyncState';
import { ComboRow, Section } from '../../components/modern';

const languageNames = new Intl.DisplayNames(undefined, { type: 'language' });
const languages = ['en', 'pt-PT', 'pt-BR', 'es', 'fr', 'de', 'it', 'nl', 'ja', 'zh', 'ar', 'hi'].map(value => ({
  value, label: `${languageNames.of(value)} (${value})`
}));
const titles = { conversations: 'Assistant Conversations', translation: 'Translation', humour: 'Humour Recognition', plugin: 'Plugin Task' };
const languageRules = [{ validator: (_: unknown, value: string) => value && isValidLocale(value)
  ? Promise.resolve() : Promise.reject(new Error('Enter a language tag such as en or pt-PT.')) }];
const filter = (text: string, option?: { label: string; value: string }) =>
  Boolean(option && (option.label + ' ' + option.value).toLowerCase().includes(text.toLowerCase()));

/**
 * One task's route, read as an answer (USER 12-14: not a record): who answers it, what happens if that fails, and what
 * needs attention. What the task asked for and why this route was chosen are there on demand.
 */
function RouteResult({ row }: { row: TaskRoutePreview }) {
  const [first, ...fallbacks] = row.accounts;
  const unavailable = !first || /unavailable/i.test(row.status);
  const describe = (account: TaskRoutePreview['accounts'][number]) => `${account.label} · ${account.model}`;
  const asked = row.declaration ? [
    `${row.declaration.tier} tier`,
    row.declaration.reasoning?.minimum ? `effort at least ${row.declaration.reasoning.minimum}` : '',
    row.declaration.reasoning?.preferred ? `prefers ${row.declaration.reasoning.preferred} effort` : '',
    `AI ${row.declaration.requirement}`
  ].filter(Boolean).join(', ') : '';
  return <li>
    <details className="pref-expander">
      <summary><span><strong>{row.title ?? titles[row.task]}</strong>
        <span className={'m-row-subtitle ' + (unavailable ? 'pref-error' : first?.cooling ? 'pref-warning' : '')}>
          {unavailable ? row.status : [describe(first), (first.effort || 'default') + ' effort',
            first.locality === 'local' && 'on this server', first.cooling && 'Resting after errors'].filter(Boolean).join(' · ')}
        </span>
      </span></summary>
      {row.settings && <Link to={row.settings.href}>{row.settings.label}</Link>}
      <div className="pref-route-children"><p>{row.reason}</p>
      {asked && <p>The task asks for {asked}.</p>}
      {first && <p>First choice · {describe(first)}{first.servedTier ? ' · ' + first.servedTier + ' tier' : ''}{first.locality === 'local' ? ' · local' : ' · cloud'}</p>}
      {fallbacks.length > 0 && <strong>Fallback Order</strong>}
      {fallbacks.length ? <ol className="route-chain">{fallbacks.map(account => <li key={account.id + '/' + account.model + '/' + account.effort}>
        {describe(account)}{account.servedTier ? ` · ${account.servedTier} tier` : ''}{account.effort ? ` · ${account.effort} effort` : ''} · {account.locality === 'local' ? 'local' : 'cloud'}{account.cooling ? ' · resting' : ''}
      </li>)}</ol> : null}
      {row.details?.length ? <dl className="route-details">{row.details.map(detail => <div key={detail.label}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl> : null}
      </div>
    </details>
  </li>;
}

function RoutePreview(props: RoutedPageProps) {
  const [params, setParams] = useSearchParams();
  const [configOpen, setConfigOpen] = useState(false);
  const binding = params.get('previewBot') || '';
  const profileId = params.get('profileId') || '';
  const sourceLocale = params.get('sourceLocale') || 'en';
  const targetLocale = params.get('targetLocale') || 'pt-PT';
  const bots = props.runtimeContext.state?.bots ?? [];
  const scopes = useOptionalPageData<Array<{ id: string; name: string }>>(binding
    ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId: binding }) : null, props.refreshKey, props.onAuthLost);
  const preview = useOptionalPageData<AiRoutingPreview>(withQueryParams(AI_ROUTING_API + '/preview',
    { runtimeBindingId: profileId ? binding : null, profileId, sourceLocale, targetLocale }), props.refreshKey, props.onAuthLost);
  function choose(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  }
  return <Space direction="vertical" size="middle" className="full-width">
    <PageChrome actions={<Button variant="text" aria-label="Configure route preview" onClick={() => setConfigOpen(true)}>Configure…</Button>} />
    {configOpen && <DialogPanel title="Configure Route Preview" open onDismiss={() => setConfigOpen(false)}>
      <Section boxed>
        <ComboRow label="Preview Bot"><ComboBox searchable clearable aria-label="Preview bot" placeholder="Installation-wide" value={binding || undefined}
          loading={props.runtimeContext.loading} filter={filter}
          options={bots.map(bot => ({ label: bot.label, value: bot.runtimeBindingId }))}
          onChange={value => choose({ previewBot: value || '', profileId: '' })} /></ComboRow>
        {binding && <ComboRow label="Bot Profile"><ComboBox searchable clearable aria-label="Bot Profile for this preview" placeholder="Choose a Bot Profile" value={profileId || undefined}
          loading={scopes.loading} filter={filter}
          options={(scopes.data ?? []).map(scope => ({ label: scope.name || scope.id, value: scope.id }))}
          onChange={value => choose({ profileId: value || '' })} /></ComboRow>}
      </Section>
      <Form key={sourceLocale + '/' + targetLocale} layout="vertical" defaultValues={{ sourceLocale, targetLocale }} onValidSubmit={values => { choose(values); setConfigOpen(false); }}>
        <Field label="Translate From" name="sourceLocale" rules={languageRules}><SuggestionInput aria-label="Source language" style={{ width: 150 }} options={languages} filter={filter} /></Field>
        <Field label="To" name="targetLocale" rules={languageRules}><SuggestionInput aria-label="Target language" style={{ width: 150 }} options={languages} filter={filter} /></Field>
        <Button type="submit">Preview direction</Button>
      </Form>
    </DialogPanel>}
    {binding && !profileId && <BodyText type="secondary" role="status">Preview is installation-wide until you choose a Bot Profile.</BodyText>}
    {scopes.error && <BodyText type="danger">{scopes.error}</BodyText>}
    <AsyncBoundary state={preview}>{data => <Section title={data.scope?.name || 'Installation-Wide Availability'}
      description="Routes for the next eligible request. Request size, sender quotas and provider health can affect the final choice.">
      <ul className="m-list pref-routes">{data.routes.map(row => <RouteResult key={row.pluginId + '/' + (row.declaration?.id ?? row.task)} row={row} />)}</ul>
    </Section>}</AsyncBoundary>
  </Space>;
}

export function AiRoutingPage(props: RoutedPageProps) {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab');
  const active = tab === 'accounts' || tab === 'usage' ? tab : 'preview';
  const show = (key: string) => { const next = new URLSearchParams(params); next.set('tab', key); setParams(next, { replace: true }); };
  return <div className="m-page pref-page">
    <PageViewSelector switcher label="AI routing view" value={active} onChange={show} options={[
      { value: 'preview', label: 'Route Preview' }, { value: 'accounts', label: 'Accounts' }, { value: 'usage', label: 'Usage' },
    ]} />
    {active === 'preview' ? <RoutePreview {...props} /> :
      <AssistantAccountsPanel key={active} refreshKey={props.refreshKey} view={active}
        {...(active === 'accounts' ? { onShowUsage: () => show('usage') } : {})} />}
  </div>;
}
