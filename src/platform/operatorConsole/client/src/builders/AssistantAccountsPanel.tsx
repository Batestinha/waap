import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Alert, App, Button, Form, Input, InputNumber, Modal, Popconfirm, Select, SkinLabel, Space, Switch, Table, Tag, Typography, useSkin, type TableColumnsType } from '@m3/ui';
import { RefreshCw, ArrowDown, ArrowUp, GripVertical, KeyRound, LogIn, Play, Plus, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../api/client';
import { AI_ACCOUNTS_API as BASE } from '../../../aiRoutingContract';
import { HeaderSlot } from '../layout/HeaderSlots';

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', openrouter: 'OpenRouter', ollama: 'Ollama'
};
const SUBSCRIPTION_PROVIDERS = ['openai', 'anthropic'];
const HEALTH: Record<string, { label: string; color: string }> = {
  untested: { label: 'Not tested', color: 'default' },
  ready: { label: 'Ready', color: 'green' },
  cooling_down: { label: 'Cooling down', color: 'orange' },
  needs_sign_in: { label: 'Needs attention', color: 'red' },
  error: { label: 'Last reply failed', color: 'red' }
};

const modelTiers = ['fast', 'balanced', 'frontier'] as const;
type ModelTier = typeof modelTiers[number];
interface ModelOption { id: string; label: string; efforts?: string[] }

export interface AssistantUsage { calls: number; failedCalls: number; inputTokens: number; outputTokens: number }

export interface AssistantBudget {
  periodKey: string;
  resetsAt: string;
  installation: { monthlyCallLimit: number | null; monthlyTokenLimit: number | null; usage: AssistantUsage };
  tasks?: Array<{ pluginId: string; taskId: string; requested: string; served: string; model: string; accountId: string; effort?: string; minimum?: string; preferred?: string; usage: AssistantUsage }>;
  features: Array<{ pluginId: string; usage: AssistantUsage }>;
}

/** Readable names for the features that call models; anything else shows its ID. */
const FEATURE_LABELS: Record<string, string> = {
  'official.nl-assistant': 'Assistant conversations',
  'core.language-pack': 'Language pack translation',
  'core.semantic-humour': 'Humour recognition'
};

function count(value: number): string {
  return value.toLocaleString();
}

function usageText(usage: AssistantUsage | undefined): string {
  const used = usage ?? { calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 };
  const failed = used.failedCalls ? ` (${count(used.failedCalls)} failed)` : '';
  return `${count(used.calls)} ${used.calls === 1 ? 'call' : 'calls'}${failed} · ${count(used.inputTokens + used.outputTokens)} tokens`;
}

function limitText(limits: { monthlyCallLimit?: number | null; monthlyTokenLimit?: number | null }): string {
  const parts = [
    limits.monthlyCallLimit != null ? `${count(limits.monthlyCallLimit)} calls` : '',
    limits.monthlyTokenLimit != null ? `${count(limits.monthlyTokenLimit)} tokens` : ''
  ].filter(Boolean);
  return parts.length ? `limit ${parts.join(' or ')}` : 'no limit';
}

function limitReached(limits: { monthlyCallLimit?: number | null; monthlyTokenLimit?: number | null }, usage: AssistantUsage | undefined): boolean {
  const calls = usage?.calls ?? 0;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  return (limits.monthlyCallLimit != null && calls >= limits.monthlyCallLimit) ||
    (limits.monthlyTokenLimit != null && tokens >= limits.monthlyTokenLimit);
}

const LIMIT_INPUT = { min: 0, max: 2_000_000_000, precision: 0, style: { width: 180 } } as const;

export interface AssistantAccount {
  id: string;
  label: string;
  provider: string;
  accessType: 'api' | 'subscription';
  model: string;
  tierModels?: Record<ModelTier, string | null>;
  disabledTiers?: ModelTier[];
  inventorySource?: string | null;
  inventoryCheckedAt?: string | null;
  inventory?: Array<ModelOption & { profiles: Array<{ tier: ModelTier | null; effort: string; source: string }> }>;
  endpoint: string;
  reasoningEffort: string | null;
  reasoningEfforts: string[];
  enabled: boolean;
  conversationEnabled?: boolean;
  credentialConfigured: boolean;
  identity: { email?: string; planType?: string } | null;
  health: string;
  lastErrorCode: string | null;
  cooldownUntil: string | null;
  locality?: 'local' | 'cloud';
  contextTokens?: number | null;
  effectiveContextTokens?: number;
  monthlyCallLimit?: number | null;
  monthlyTokenLimit?: number | null;
  usage?: AssistantUsage;
}

/** Lists the account's models when opened, so the list is always current. */
function ModelSelect(props: { account: AssistantAccount; tier: ModelTier; disabled: boolean; onSelect: (model: string | null) => void }): ReactElement {
  const { account } = props;
  const chosen = account.tierModels ? account.tierModels[props.tier] : props.tier === 'balanced' ? account.model : null;
  const [search, setSearch] = useState('');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const load = (open: boolean) => {
    if (!open) return;
    setLoading(true);
    setError('');
    void api<{ models: ModelOption[] }>(`${BASE}/${encodeURIComponent(account.id)}/models`)
      .then((catalog) => setModels(catalog.models))
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setLoading(false));
  };
  const options = (chosen && !models.some(model => model.id === chosen) ? [{ id: chosen, label: chosen }, ...models] : models)
    .map((model) => ({ value: model.id, label: model.label === model.id ? model.id : `${model.label} (${model.id})` }));
  if (/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(search) && !options.some(o => o.value === search)) options.push({ value: search, label: search });
  return (
    <Select
      size="small"
      onSearch={setSearch}
      showSearch
      optionFilterProp="label"
      style={{ minWidth: 180, maxWidth: '100%' }}
      popupMatchSelectWidth={false}
      aria-label={`${props.tier} model for ${account.label}`}
      placeholder="Automatic" allowClear
      value={account.disabledTiers?.includes(props.tier) ? '__disabled__' : chosen || '__auto__'}
      disabled={props.disabled}
      loading={loading}
      options={[{ value: '__auto__', label: 'Automatic' }, { value: '__disabled__', label: 'Disabled' }, ...options]}
      onOpenChange={open => { setSearch(''); load(open); }}
      onChange={value => props.onSelect(value === '__disabled__' ? null : value ?? '__auto__')}
      dropdownRender={(menu) => (
        <>
          {error ? <Alert type="error" showIcon message={error} style={{ margin: 4, maxWidth: 360 }} /> : null}
          {menu}
        </>
      )}
    />
  );
}

/** Offers what the selected model reports, or the provider's levels when the model does not say. */
function EffortSelect(props: { account: AssistantAccount; disabled: boolean; onSelect: (effort: string | null) => void }): ReactElement | null {
  const { account } = props;
  const [modelEfforts, setModelEfforts] = useState<string[] | undefined>(undefined);
  useEffect(() => setModelEfforts(undefined), [account.model]);
  if (account.reasoningEfforts.length === 0) return null;
  const load = (open: boolean) => {
    if (!open) return;
    void api<{ models: ModelOption[] }>(`${BASE}/${encodeURIComponent(account.id)}/models`)
      .then((catalog) => setModelEfforts(catalog.models.find((model) => model.id === account.model)?.efforts))
      .catch(() => undefined);
  };
  const known = modelEfforts && modelEfforts.length > 0 ? modelEfforts : account.reasoningEfforts;
  const levels = account.reasoningEffort && !known.includes(account.reasoningEffort) ? [account.reasoningEffort, ...known] : known;
  if (modelEfforts && modelEfforts.length === 0) {
    return <Typography.Text type="secondary">No effort setting on this model</Typography.Text>;
  }
  return (
    <Select
      size="small"
      style={{ minWidth: 150 }}
      popupMatchSelectWidth={false}
      aria-label={`Reasoning effort for ${account.label}`}
      value={account.reasoningEffort ?? 'scope'}
      disabled={props.disabled}
      options={[
        { value: 'scope', label: 'Use feature default' },
        ...levels.map((level) => ({ value: level, label: `Effort: ${level}` }))
      ]}
      onOpenChange={load}
      onChange={(value: string) => props.onSelect(value === 'scope' ? null : value)}
    />
  );
}

type Tone = 'none' | 'some' | 'high';
/** A failure share of 10 % or more is "high": shown in the error colour and raised as an alert. */
function failureTone(usage: AssistantUsage | undefined): Tone {
  if (!usage?.failedCalls) return 'none';
  return usage.failedCalls / Math.max(usage.calls, 1) >= 0.1 ? 'high' : 'some';
}
function percent(part: number, whole: number): string {
  return whole ? `${Math.round((part * 1000) / whole) / 10}%` : '0%';
}
function tokensOf(usage: AssistantUsage | undefined): number {
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}
const TIER_LABEL: Record<string, string> = { fast: 'Fast', balanced: 'Balanced', frontier: 'Frontier' };
function featureLabel(pluginId: string): string {
  if (FEATURE_LABELS[pluginId]) return FEATURE_LABELS[pluginId]!;
  const name = pluginId.replace(/^(official|core)\./, '').replace(/[-_.]+/g, ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}
function taskLabel(taskId: string): string {
  const name = taskId.replace(/[-_.]+/g, ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The failed count of a usage, in the error colour when there are failures. */
function FailedCount({ usage }: { usage: AssistantUsage | undefined }): ReactElement {
  const tone = failureTone(usage);
  return <span className="ai-failed" data-tone={tone}>{count(usage?.failedCalls ?? 0)}</span>;
}

/** This month at a glance: calls, failed (with its share) and tokens; failures are never ordinary metadata. */
function UsageSummary({ budget, onShowUsage }: { budget: AssistantBudget; onShowUsage?: (() => void) | undefined }): ReactElement {
  const usage = budget.installation.usage;
  const tone = failureTone(usage);
  return <section className="ai-summary" aria-label="This month">
    <div className="ai-summary-head">
      <h3 className="ai-summary-title"><SkinLabel>This month</SkinLabel></h3>
      <span className="ai-summary-note">Counts restart on {new Date(budget.resetsAt).toLocaleDateString()}</span>
    </div>
    <div className="ai-stats">
      <div className="ai-stat"><span className="ai-stat-label">Calls</span><span className="ai-stat-value">{count(usage.calls)}</span></div>
      <div className="ai-stat" data-tone={tone}>
        <span className="ai-stat-label">Failed</span>
        <span className="ai-stat-value">{count(usage.failedCalls)}</span>
        <span className="ai-stat-note">{percent(usage.failedCalls, usage.calls)} of calls
          {usage.failedCalls && onShowUsage ? <> · <Button type="link" size="small" onClick={onShowUsage}>See where</Button></> : null}</span>
      </div>
      <div className="ai-stat"><span className="ai-stat-label">Tokens</span><span className="ai-stat-value">{count(tokensOf(usage))}</span></div>
    </div>
  </section>;
}

interface AccountHandlers {
  onMove: (delta: number) => void;
  onToggle: (enabled: boolean) => void;
  onTest: () => void;
  onEdit: () => void;
  onInventory: () => void;
  onSignIn: () => void;
  onModel: (tier: ModelTier, model: string | null) => void;
  onEffort: (effort: string | null) => void;
  onRemove: () => void;
}

function RemoveButton(props: { account: AssistantAccount; busy: boolean; onRemove: () => void; label?: string }): ReactElement {
  return <Popconfirm
    title={`Remove ${props.account.label}?`}
    description="This deletes its stored credential. It cannot be undone."
    okText="Remove"
    okButtonProps={{ danger: true }}
    onConfirm={props.onRemove}
  >
    <Button size="small" danger icon={<Trash2 size={14} />} disabled={props.busy}>{props.label ?? 'Remove'}</Button>
  </Popconfirm>;
}

/** Everything about one account that is edited in place: models, effort, state and the account's facts. */
function AccountDetails(props: { account: AssistantAccount; busy: boolean; handlers: AccountHandlers; actions: boolean; index: number; total: number }): ReactElement {
  const { account, handlers } = props;
  const facts: Array<[string, string]> = [
    ['Provider', `${PROVIDER_LABELS[account.provider] ?? account.provider} · ${account.accessType === 'subscription' ? 'Subscription' : 'API'} · ${account.locality === 'local' ? 'Local' : 'Cloud'}`],
    ...(account.identity?.email ? [['Signed in as', account.identity.email] as [string, string]] : []),
    ['This month', usageText(account.usage)],
    ['Monthly limit', limitText(account).replace(/^limit /, '').replace(/^no limit$/, 'None')],
    ...(account.locality === 'local' && account.effectiveContextTokens ? [['Context', `${count(account.effectiveContextTokens)} tokens`] as [string, string]] : []),
    ...(account.enabled && account.lastErrorCode ? [['Last error', account.lastErrorCode] as [string, string]] : []),
    ['Replies', account.conversationEnabled === false ? 'Excluded from conversational replies' : 'Used for conversational replies']
  ];
  return <div className="ai-account-details">
    <div className="ai-detail-block">
      <div className="ai-detail-heading">Models</div>
      <div className="ai-model-grid">
        {modelTiers.map(tier => <label key={tier} className="ai-model-field"><span>{TIER_LABEL[tier]}</span>
          <ModelSelect account={account} tier={tier} disabled={props.busy} onSelect={model => handlers.onModel(tier, model)} /></label>)}
        {account.reasoningEfforts.length ? <label className="ai-model-field"><span>Reasoning effort</span>
          <EffortSelect account={account} disabled={props.busy} onSelect={handlers.onEffort} /></label> : null}
      </div>
      <Button size="small" onClick={handlers.onInventory}>Model inventory</Button>
    </div>
    <dl className="ai-facts">
      {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      {limitReached(account, account.usage) ? <div><dt>Limit</dt><dd><Tag color="orange">Monthly limit reached</Tag></dd></div> : null}
    </dl>
    <div className="ai-account-actions">
      <Switch checked={account.enabled} disabled={props.busy} checkedChildren="Active" unCheckedChildren="Inactive"
        aria-label={`${account.label} active`} onChange={handlers.onToggle} />
      {account.accessType === 'subscription'
        ? <Button size="small" icon={<LogIn size={14} />} disabled={props.busy} onClick={handlers.onSignIn}>{account.identity ? 'Sign in again' : 'Sign in'}</Button>
        : null}
      {props.actions ? <>
        <Button size="small" icon={<Play size={14} />} disabled={props.busy} onClick={handlers.onTest}>Test</Button>
        <Button size="small" icon={<KeyRound size={14} />} disabled={props.busy} onClick={handlers.onEdit}>Edit</Button>
        <Button size="small" aria-label={`Move ${account.label} up`} icon={<ArrowUp size={14} />} disabled={props.busy || props.index === 0} onClick={() => handlers.onMove(-1)} />
        <Button size="small" aria-label={`Move ${account.label} down`} icon={<ArrowDown size={14} />} disabled={props.busy || props.index === props.total - 1} onClick={() => handlers.onMove(1)} />
        <RemoveButton account={account} busy={props.busy} onRemove={handlers.onRemove} />
      </> : null}
    </div>
  </div>;
}

function StatusTag({ account }: { account: AssistantAccount }): ReactElement {
  const health = HEALTH[account.health] ?? HEALTH.untested!;
  return <Tag color={account.enabled ? health.color : 'default'}>{account.enabled ? health.label : 'Inactive'}</Tag>;
}

/** Material: an expandable list item per account; the header says what it is and how it is doing, the body edits it. */
function AccountItem(props: { account: AssistantAccount; index: number; total: number; busy: boolean; open: boolean; onOpen: (open: boolean) => void; handlers: AccountHandlers }): ReactElement {
  const { account } = props;
  const sortable = useSortable({ id: account.id });
  const usage = account.usage;
  return <li ref={sortable.setNodeRef} className="ai-account" data-open={props.open || undefined}
    style={{ transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition }}>
    <div className="ai-account-head">
      <Button type="text" size="small" className="ai-account-grip" aria-label={`Drag ${account.label}`} icon={<GripVertical size={16} />} {...sortable.attributes} {...sortable.listeners} />
      <button type="button" className="ai-account-toggle" aria-expanded={props.open} onClick={() => props.onOpen(!props.open)}>
        <span className="ai-account-rank">{props.index + 1}</span>
        <span className="ai-account-copy">
          <span className="ai-account-name">{account.label}</span>
          <span className="ai-account-meta">{PROVIDER_LABELS[account.provider] ?? account.provider} · {account.accessType === 'subscription' ? 'Subscription' : 'API'} · {account.locality === 'local' ? 'Local' : 'Cloud'}{account.identity?.email ? ` · ${account.identity.email}` : ''}</span>
        </span>
        <span className="ai-account-usage">{count(usage?.calls ?? 0)} calls{usage?.failedCalls ? <> · <FailedCount usage={usage} /> failed</> : null}</span>
        <StatusTag account={account} />
      </button>
    </div>
    {props.open ? <AccountDetails account={account} busy={props.busy} handlers={props.handlers} actions index={props.index} total={props.total} /> : null}
  </li>;
}

/** Breeze: the accounts as a table (one row each, comparable columns) with a properties pane for the selected one and
 *  a tool bar acting on the selection, as KDE applications show a list of configurable objects. */
function AccountsTable(props: { accounts: AssistantAccount[]; busy: boolean; handlersFor: (account: AssistantAccount, index: number) => AccountHandlers }): ReactElement {
  const [selectedId, setSelectedId] = useState<string>();
  const index = Math.max(0, props.accounts.findIndex(account => account.id === selectedId));
  const selected = props.accounts[index];
  const handlers = selected ? props.handlersFor(selected, index) : undefined;
  return <div className="ai-accounts-table">
    {selected && handlers ? <div className="ai-toolbar" role="toolbar" aria-label={`Actions for ${selected.label}`}>
      <Button size="small" icon={<Play size={14} />} disabled={props.busy} onClick={handlers.onTest}>Test</Button>
      <Button size="small" icon={<KeyRound size={14} />} disabled={props.busy} onClick={handlers.onEdit}>Edit</Button>
      <Button size="small" icon={<ArrowUp size={14} />} disabled={props.busy || index === 0} onClick={() => handlers.onMove(-1)}>Move Up</Button>
      <Button size="small" icon={<ArrowDown size={14} />} disabled={props.busy || index === props.accounts.length - 1} onClick={() => handlers.onMove(1)}>Move Down</Button>
      <span className="ai-toolbar-spacer" />
      <RemoveButton account={selected} busy={props.busy} onRemove={handlers.onRemove} />
    </div> : null}
    <Table<AssistantAccount>
      size="small"
      rowKey="id"
      pagination={false}
      dataSource={props.accounts}
      rowClassName={(account) => account.id === selected?.id ? 'is-selected' : ''}
      onRow={(account) => ({ onClick: () => setSelectedId(account.id), 'aria-selected': account.id === selected?.id, tabIndex: 0,
        onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(account.id); } } })}
      columns={[
        { key: 'rank', title: '#', width: 36, render: (_: unknown, __: AssistantAccount, i: number) => i + 1 },
        { key: 'name', title: 'Account', render: (_: unknown, account: AssistantAccount) => <span className="ai-cell-name">{account.label}
          {account.identity?.email ? <span className="ai-cell-sub">{account.identity.email}</span> : null}</span> },
        { key: 'provider', title: 'Provider', render: (_: unknown, account: AssistantAccount) => PROVIDER_LABELS[account.provider] ?? account.provider },
        { key: 'access', title: 'Access', render: (_: unknown, account: AssistantAccount) => account.accessType === 'subscription' ? 'Subscription' : 'API' },
        { key: 'where', title: 'Where', render: (_: unknown, account: AssistantAccount) => account.locality === 'local' ? 'Local' : 'Cloud' },
        { key: 'status', title: 'Status', render: (_: unknown, account: AssistantAccount) => <StatusTag account={account} /> },
        { key: 'calls', title: 'Calls', align: 'right', render: (_: unknown, account: AssistantAccount) => count(account.usage?.calls ?? 0) },
        { key: 'failed', title: 'Failed', align: 'right', render: (_: unknown, account: AssistantAccount) => <FailedCount usage={account.usage} /> },
        { key: 'tokens', title: 'Tokens', align: 'right', render: (_: unknown, account: AssistantAccount) => count(tokensOf(account.usage)) }
      ]}
    />
    {selected && handlers ? <fieldset className="ai-properties">
      <legend>{selected.label}</legend>
      <AccountDetails account={selected} busy={props.busy} handlers={handlers} actions={false} index={index} total={props.accounts.length} />
    </fieldset> : null}
  </div>;
}

interface LoginState {
  status: string;
  verificationUri: string | null;
  userCode: string | null;
  needsCode: boolean;
  errorCode: string | null;
}

/** Runs one sign-in: shows the provider's link and code, and polls until it ends. */
function SignInModal(props: { account: AssistantAccount; onClose: () => void }): ReactElement {
  const { message } = App.useApp();
  const path = `${BASE}/${encodeURIComponent(props.account.id)}/login`;
  const [login, setLogin] = useState<LoginState | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const finished = login?.status === 'succeeded' || login?.status === 'failed' || login?.status === 'cancelled';

  useEffect(() => {
    let live = true;
    void api<LoginState>(path, { method: 'POST', bodyJson: {} })
      .then((state) => { if (live) setLogin(state); })
      .catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [path]);
  useEffect(() => {
    if (!login || finished) return undefined;
    const timer = setInterval(() => {
      void api<LoginState | null>(path).then((state) => { if (state) setLogin(state); }).catch(() => undefined);
    }, 2000);
    return () => clearInterval(timer);
  }, [path, login, finished]);
  useEffect(() => {
    if (login?.status === 'succeeded') {
      message.success(`${props.account.label} is signed in.`);
      props.onClose();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [login?.status]);

  const cancel = () => {
    if (login && !finished) void api(path, { method: 'DELETE' }).catch(() => undefined);
    props.onClose();
  };
  const submitCode = () => {
    void api(`${path}/code`, { method: 'POST', bodyJson: { code } })
      .then(() => setCode(''))
      .catch((failure: unknown) => setError(errorMessage(failure)));
  };
  return (
    <Modal title={`Sign in: ${props.account.label}`} open footer={<Button onClick={cancel}>{finished ? 'Close' : 'Cancel'}</Button>} onCancel={cancel}>
      <Space direction="vertical" className="full-width">
        {error ? <Alert type="error" showIcon message={error} /> : null}
        {login?.status === 'failed' ? <Alert type="error" showIcon message={`Sign-in failed: ${login.errorCode ?? 'unknown error'}`} /> : null}
        {!error && !finished && !login?.verificationUri ? <Typography.Text type="secondary">Waiting for the provider&apos;s link…</Typography.Text> : null}
        {login?.verificationUri ? (
          <Typography.Link href={login.verificationUri} target="_blank" rel="noreferrer">Open the sign-in page</Typography.Link>
        ) : null}
        {login?.userCode ? <Typography.Text>Enter this code there: <Typography.Text strong copyable>{login.userCode}</Typography.Text></Typography.Text> : null}
        {login?.needsCode ? (
          <Space.Compact className="full-width">
            <Input aria-label="Code from the sign-in page" placeholder="Paste the code from the sign-in page" value={code} onChange={(event) => setCode(event.target.value)} />
            <Button type="primary" disabled={!code.trim()} onClick={submitCode}>Submit</Button>
          </Space.Compact>
        ) : null}
      </Space>
    </Modal>
  );
}

function InventoryDialog({ account, onClose, reload }: { account: AssistantAccount; onClose: () => void; reload: () => Promise<void> }) {
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('default');
  const [tier, setTier] = useState<ModelTier>('balanced');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const selected = account.inventory?.find(m => m.id === model);
  const verified = selected?.efforts ?? [];
  const suggested = account.inventorySource === 'suggested' && account.accessType === 'subscription' ? account.reasoningEfforts : [];
  const levels = [...new Set([...verified, ...suggested, ...(account.accessType === 'api' && ['openai','anthropic','openrouter'].includes(account.provider)
    ? ['low','medium','high'] : [])])];
  const base = BASE + '/' + encodeURIComponent(account.id);
  async function act(kind: 'refresh' | 'assign' | 'benchmark') {
    setBusy(true);
    setStatus('');
    try {
      if (kind === 'refresh') await api(base + '/models' + (model ? '?model=' + encodeURIComponent(model) : ''));
      if (kind === 'assign') await api(base + '/model-tier', { method: 'PUT', bodyJson: { model, effort, tier } });
      if (kind === 'benchmark') {
        const report = await api<{ tier: ModelTier | null; cases: Array<{ correct: boolean }> }>(base + '/benchmark', { method: 'POST',
          bodyJson: { model, effort, ceiling: tier, maxCalls: 3, runId: crypto.randomUUID() } });
        setStatus(report.cases.filter(c => c.correct).length + '/3 correct · ' + (report.tier ?? 'Unqualified'));
      }
      await reload();
    } catch (error) { setStatus(errorMessage(error)); } finally { setBusy(false); }
  }
  return <Modal title={'Model inventory · ' + account.label} open onCancel={onClose} footer={null}>
    <Space direction="vertical" className="full-width">
      <Space wrap><Button icon={<RefreshCw size={14} />} loading={busy} onClick={() => void act('refresh')}>{account.provider === 'ollama' && selected ? 'Refresh model controls' : 'Refresh catalog'}</Button>
        <Typography.Text type="secondary">{account.inventorySource === 'suggested' ? 'Suggested by provider' :
          account.inventoryCheckedAt ? 'Checked ' + new Date(account.inventoryCheckedAt).toLocaleString() : 'Awaiting discovery'}</Typography.Text></Space>
      <Form layout="vertical">
        <Form.Item label="Model"><Select showSearch optionFilterProp="label" placeholder="Choose a model" {...(model && { value: model })}
          options={(account.inventory ?? []).map(m => ({ value: m.id, label: m.label === m.id ? m.id : m.label + ' (' + m.id + ')' }))}
          onChange={value => { setModel(value); setEffort(account.inventory?.find(m => m.id === value)?.efforts?.[0] ?? (account.accessType === 'subscription' ? 'low' : 'default')); setStatus(''); }} /></Form.Item>
        {selected && <><Space wrap>{selected.profiles.length ? selected.profiles.map(p => <Tag key={p.effort}>{p.effort} · {p.tier ?? 'Unqualified'} · {p.source}</Tag>) : <Tag>Unclassified</Tag>}</Space>
          <Form.Item label="Reasoning effort"><Select value={effort} onChange={setEffort} options={levels.map(value => ({
            value, label: verified.includes(value) ? value : value + ' (benchmark required)' }))} /></Form.Item>
          <Form.Item label="Tier to assign or evaluate"><Select value={tier} onChange={setTier} options={modelTiers.map(value => ({ value, label: value }))} /></Form.Item>
          <Space wrap><Button disabled={busy || !verified.includes(effort)} onClick={() => void act('assign')}>Assign tier</Button>
            <Popconfirm title="Run three synthetic model calls?" description={account.accessType === 'subscription' ? 'Uses up to three requests from this subscription and its AI budget.' : 'Uses this account and its AI budget. Each response is capped at 1,024 output tokens.'}
              onConfirm={() => act('benchmark')}><Button disabled={busy || !levels.includes(effort)} icon={<Play size={14} />}>Benchmark</Button></Popconfirm></Space></>}
      </Form>
      {status && <Typography.Text role="status">{status}</Typography.Text>}
    </Space>
  </Modal>;
}

/**
 * AI accounts (USER 12-14 review): the accounts come before the statistics, failures are never ordinary metadata, and
 * usage is a sortable table. view "accounts": this month at a glance, the shared limits, then the accounts (Material:
 * expandable list items; Breeze: a table with a properties pane). view "usage": the same summary and the usage tables.
 */
export function AssistantAccountsPanel(props: { refreshKey: number; view: 'accounts' | 'usage'; onShowUsage?: () => void }): ReactElement {
  const { message } = App.useApp();
  const { skin } = useSkin();
  const [accounts, setAccounts] = useState<AssistantAccount[]>([]);
  const [budget, setBudget] = useState<AssistantBudget | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<AssistantAccount | 'new' | null>(null);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [inventoryId, setInventoryId] = useState<string>();
  const inventoryAccount = accounts.find(account => account.id === inventoryId);
  const [signingIn, setSigningIn] = useState<AssistantAccount | null>(null);
  const [form] = Form.useForm();
  const accessType = Form.useWatch('accessType', form) as string | undefined;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  const load = useCallback(async () => {
    try {
      const result = await api<{ accounts: AssistantAccount[]; budget?: AssistantBudget }>(BASE);
      setAccounts(result.accounts);
      setBudget(result.budget ?? null);
      setLoadError('');
    } catch (error) {
      setLoadError(errorMessage(error));
    }
  }, []);
  useEffect(() => { void load(); }, [load, props.refreshKey]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setBusy(false);
      await load();
    }
  };
  const saveOrder = (next: AssistantAccount[]) => {
    setAccounts(next);
    void run(async () => {
      await api(`${BASE}/order`, { method: 'PUT', bodyJson: { accountIds: next.map((account) => account.id) } });
    });
  };
  const move = (index: number, delta: number) => saveOrder(arrayMove(accounts, index, index + delta));
  const onDragEnd = (event: DragEndEvent) => {
    const from = accounts.findIndex((account) => account.id === event.active.id);
    const to = accounts.findIndex((account) => account.id === event.over?.id);
    if (from >= 0 && to >= 0 && from !== to) saveOrder(arrayMove(accounts, from, to));
  };
  const test = (account: AssistantAccount) => run(async () => {
    const result = await api<{ answered: boolean; failureCode?: string; failureDetail?: string }>(`${BASE}/${encodeURIComponent(account.id)}/test`, { method: 'POST', bodyJson: {} });
    if (result.answered) message.success(`${account.label} answered.`);
    else message.error(`${account.label} failed: ${result.failureDetail ?? result.failureCode ?? 'unknown error'}`, 10);
  });
  const openEditor = (target: AssistantAccount | 'new') => {
    form.resetFields();
    form.setFieldsValue(target === 'new'
      ? { accessType: 'api', provider: 'openai', conversationEnabled: true }
      : { label: target.label, model: target.tierModels ? target.tierModels.balanced : target.model, endpoint: target.endpoint, conversationEnabled: target.conversationEnabled ?? true,
        monthlyCallLimit: target.monthlyCallLimit ?? null, monthlyTokenLimit: target.monthlyTokenLimit ?? null,
        contextTokens: target.contextTokens ?? null });
    setEditing(target);
  };
  const submit = async () => {
    const values = await form.validateFields() as Record<string, string | number | boolean | null | undefined>;
    const body = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined && value !== ''));
    await run(async () => {
      if (editing === 'new') {
        await api(BASE, { method: 'POST', bodyJson: body });
      } else if (editing) {
        if (!body.model || body.model === editing.model) delete body.model;
        await api(`${BASE}/${encodeURIComponent(editing.id)}`, { method: 'PATCH', bodyJson: body });
      }
      setEditing(null);
    });
  };
  // Auto-saves on blur or Enter; the field keeps its draft and only the totals reload.
  const saveBudget = (field: 'monthlyCallLimit' | 'monthlyTokenLimit', value: number | null) => {
    if (!budget || budget.installation[field] === value) return;
    void run(async () => {
      await api(`${BASE}/budget`, { method: 'PUT', bodyJson: {
        monthlyCallLimit: budget.installation.monthlyCallLimit,
        monthlyTokenLimit: budget.installation.monthlyTokenLimit,
        [field]: value
      } });
      message.success(value === null ? 'Monthly limit removed.' : 'Monthly limit saved.');
    });
  };
  const budgetInput = (field: 'monthlyCallLimit' | 'monthlyTokenLimit', label: string) => (
    <label className="ai-limit-field">
      <span className="ai-limit-label">{label === 'calls' ? 'Calls per month' : 'Tokens per month'}</span>
      <InputNumber
        {...LIMIT_INPUT}
        style={{ width: '100%' }}
        key={`${field}:${budget?.installation[field] ?? 'none'}`}
        aria-label={`Monthly ${label} limit for all accounts`}
        placeholder="No limit"
        {...(budget?.installation[field] != null ? { defaultValue: budget.installation[field] } : {})}
        disabled={busy || !budget}
        onBlur={(event) => {
          const text = event.target.value.replace(/[^0-9]/g, '');
          saveBudget(field, text ? Number(text) : null);
        }}
        onPressEnter={(event) => (event.target as HTMLInputElement).blur()}
      />
    </label>
  );
  const handlersFor = (account: AssistantAccount, index: number): AccountHandlers => ({
    onMove: (delta) => move(index, delta),
    onToggle: (enabled) => void run(async () => {
      await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: { enabled } });
    }),
    onTest: () => void test(account),
    onEdit: () => openEditor(account),
    onInventory: () => setInventoryId(account.id),
    onSignIn: () => setSigningIn(account),
    onEffort: (reasoningEffort) => void run(async () => {
      await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: { reasoningEffort } });
      message.success(`${account.label} effort saved. Press Test to check it.`);
    }),
    onModel: (tier, model) => void run(async () => {
      await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: model === '__auto__' ? { automaticTier: tier } : { tierModels: { [tier]: model } } });
      message.success(`${tier} model saved.`);
    }),
    onRemove: () => void run(async () => {
      await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
    })
  });
  const installationReached = budget ? limitReached(budget.installation, budget.installation.usage) : false;
  const newAccount = editing === 'new';
  const editingSubscription = editing === 'new' ? accessType === 'subscription' : editing?.accessType === 'subscription';
  const usage = budget?.installation.usage;
  const failureAlert = usage && failureTone(usage) === 'high'
    ? <Alert type="error" showIcon message={`${count(usage.failedCalls)} of ${count(usage.calls)} model calls failed this month (${percent(usage.failedCalls, usage.calls)}).`}
      description={props.view === 'accounts' ? 'The Usage tab shows which features and accounts fail.' : 'The tables below list the failing features first.'}
      action={props.view === 'accounts' && props.onShowUsage ? <Button size="small" onClick={props.onShowUsage}>See where</Button> : undefined} />
    : null;

  const accountsView = <>
    {failureAlert}
    {budget ? <UsageSummary budget={budget} onShowUsage={props.onShowUsage} /> : null}
    <section className="m-section ai-limits" aria-labelledby="ai-limits-title">
      <div className="m-section-header"><div className="m-section-heading">
        <h3 className="m-section-title" id="ai-limits-title"><SkinLabel>Shared monthly limits</SkinLabel></h3>
        <p className="m-section-description">For all accounts together. When one is reached, new model calls are blocked until the counts restart or the limit is raised.</p>
      </div></div>
      <div className="ai-limit-fields">
        {budgetInput('monthlyCallLimit', 'calls')}
        {budgetInput('monthlyTokenLimit', 'tokens')}
      </div>
      {installationReached ? <Alert type="warning" showIcon message="The monthly limit for all accounts is reached. New model calls are blocked until the counts restart or the limit is raised." /> : null}
    </section>
    <section className="m-section ai-accounts" aria-labelledby="ai-accounts-title">
      <div className="m-section-header">
        <div className="m-section-heading">
          <h3 className="m-section-title" id="ai-accounts-title"><SkinLabel>Accounts</SkinLabel></h3>
          <p className="m-section-description">In order of preference. Each feature uses the accounts allowed by its task and Bot Profile.</p>
        </div>
        {skin === 'breeze'
          ? <HeaderSlot name="actions"><Button icon={<Plus size={16} />} onClick={() => openEditor('new')}>Add account</Button>
            <Button icon={<RefreshCw size={16} />} disabled={busy} onClick={() => void load()}>Refresh</Button></HeaderSlot>
          : <div className="m-section-actions"><Button type="primary" icon={<Plus size={16} />} onClick={() => openEditor('new')}>Add account</Button></div>}
      </div>
      {loadError ? <Alert type="error" showIcon message={loadError} /> : null}
      {!loadError && budget && accounts.length === 0 ? <Alert type="warning" showIcon message="Add an account to make models available to AI features." /> : null}
      {accounts.length === 0 ? null : skin === 'breeze'
        ? <AccountsTable accounts={accounts} busy={busy} handlersFor={handlersFor} />
        : <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]} onDragEnd={onDragEnd}>
          <SortableContext items={accounts.map((account) => account.id)} strategy={verticalListSortingStrategy}>
            <ul className="ai-account-list">
              {accounts.map((account, index) => <AccountItem key={account.id} account={account} index={index} total={accounts.length} busy={busy}
                open={openIds.includes(account.id)}
                onOpen={(open) => setOpenIds(ids => open ? [...ids, account.id] : ids.filter(id => id !== account.id))}
                handlers={handlersFor(account, index)} />)}
            </ul>
          </SortableContext>
        </DndContext>}
    </section>
  </>;

  const labelOf = (accountId: string) => accounts.find(account => account.id === accountId)?.label ?? accountId;
  type FeatureRow = { key: string; feature: string; calls: number; failed: number; rate: number; tokens: number; usage: AssistantUsage };
  type TaskRow = FeatureRow & { task: string; tier: string; model: string; effort: string; account: string };
  const featureRows: FeatureRow[] = (budget?.features ?? []).map(feature => ({ key: feature.pluginId, feature: featureLabel(feature.pluginId),
    calls: feature.usage.calls, failed: feature.usage.failedCalls, rate: feature.usage.failedCalls / Math.max(feature.usage.calls, 1),
    tokens: tokensOf(feature.usage), usage: feature.usage }));
  const taskRows: TaskRow[] = (budget?.tasks ?? []).map(task => ({
    key: JSON.stringify([task.pluginId, task.taskId, task.accountId, task.served, task.model, task.requested, task.effort, task.minimum, task.preferred]),
    feature: featureLabel(task.pluginId), task: taskLabel(task.taskId),
    tier: task.requested === task.served ? TIER_LABEL[task.served] ?? task.served : `${TIER_LABEL[task.requested] ?? task.requested} → ${TIER_LABEL[task.served] ?? task.served}`,
    model: task.model, account: labelOf(task.accountId),
    effort: [task.effort, task.minimum ? `min ${task.minimum}` : '', task.preferred ? `pref ${task.preferred}` : ''].filter(Boolean).join(' · '),
    calls: task.usage.calls, failed: task.usage.failedCalls, rate: task.usage.failedCalls / Math.max(task.usage.calls, 1),
    tokens: tokensOf(task.usage), usage: task.usage }));
  const anyFailed = featureRows.some(row => row.failed > 0);
  const numberColumns = <T extends FeatureRow>(): TableColumnsType<T> => [
    { key: 'calls', title: 'Calls', dataIndex: 'calls', align: 'right', sorter: (a, b) => a.calls - b.calls, defaultSortOrder: anyFailed ? undefined : 'descend', render: (value: number) => count(value) },
    { key: 'failed', title: 'Failed', dataIndex: 'failed', align: 'right', sorter: (a, b) => a.failed - b.failed, render: (_: number, row: T) => <FailedCount usage={row.usage} /> },
    { key: 'rate', title: 'Failure rate', dataIndex: 'rate', align: 'right', sorter: (a, b) => a.rate - b.rate, defaultSortOrder: anyFailed ? 'descend' : undefined,
      render: (_: number, row: T) => <span className="ai-failed" data-tone={failureTone(row.usage)}>{percent(row.failed, row.calls)}</span> },
    { key: 'tokens', title: 'Tokens', dataIndex: 'tokens', align: 'right', sorter: (a, b) => a.tokens - b.tokens, render: (value: number) => count(value) }
  ];
  const usageView = <>
    {failureAlert}
    {budget ? <UsageSummary budget={budget} /> : null}
    {loadError ? <Alert type="error" showIcon message={loadError} /> : null}
    <section className="m-section ai-usage" aria-labelledby="ai-usage-features">
      <div className="m-section-header"><div className="m-section-heading">
        <h3 className="m-section-title" id="ai-usage-features"><SkinLabel>By feature</SkinLabel></h3>
        <p className="m-section-description">Every feature that called a model this month.</p>
      </div></div>
      <Table<FeatureRow> size="small" rowKey="key" pagination={false} dataSource={featureRows}
        locale={{ emptyText: 'No model calls this month.' }}
        rowClassName={(row) => failureTone(row.usage) === 'high' ? 'ai-row-failing' : ''}
        columns={[{ key: 'feature', title: 'Feature', dataIndex: 'feature', sorter: true }, ...numberColumns<FeatureRow>()]} />
    </section>
    <section className="m-section ai-usage" aria-labelledby="ai-usage-tasks">
      <div className="m-section-header"><div className="m-section-heading">
        <h3 className="m-section-title" id="ai-usage-tasks"><SkinLabel>By task and model</SkinLabel></h3>
        <p className="m-section-description">Which account and model served each task, at which tier. An arrow means a different tier served than the task asked for.</p>
      </div></div>
      <Table<TaskRow> size="small" rowKey="key" pagination={false} dataSource={taskRows} scroll={{ x: 900 }}
        locale={{ emptyText: 'No model calls this month.' }}
        rowClassName={(row) => failureTone(row.usage) === 'high' ? 'ai-row-failing' : ''}
        columns={[
          { key: 'feature', title: 'Feature', dataIndex: 'feature', sorter: true },
          { key: 'task', title: 'Task', dataIndex: 'task', sorter: true },
          { key: 'tier', title: 'Tier', dataIndex: 'tier', sorter: true },
          { key: 'account', title: 'Account', dataIndex: 'account', sorter: true },
          { key: 'model', title: 'Model', dataIndex: 'model', sorter: true },
          { key: 'effort', title: 'Effort', dataIndex: 'effort' },
          ...numberColumns<TaskRow>()
        ]} />
    </section>
  </>;

  return (
    <div className="ai-panel">
      {props.view === 'usage' ? usageView : accountsView}
      {inventoryAccount && <InventoryDialog account={inventoryAccount} onClose={() => setInventoryId(undefined)} reload={load} />}
      <Modal
        title={newAccount ? 'Add account' : 'Edit account'}
        open={editing !== null}
        okText="Save"
        confirmLoading={busy}
        onOk={() => void submit()}
        onCancel={() => setEditing(null)}
        destroyOnHidden
        forceRender
      >
        <Form form={form} layout="vertical">
          {newAccount ? (
            <>
              <Form.Item name="accessType" label="Access" rules={[{ required: true }]}>
                <Select
                  options={[{ value: 'api', label: 'API key' }, { value: 'subscription', label: 'Subscription sign-in' }]}
                  onChange={(value: string) => {
                    if (value === 'subscription' && !SUBSCRIPTION_PROVIDERS.includes(String(form.getFieldValue('provider')))) form.setFieldValue('provider', 'openai');
                  }}
                />
              </Form.Item>
              <Form.Item name="provider" label="Provider" rules={[{ required: true }]}>
                <Select options={Object.entries(PROVIDER_LABELS)
                  .filter(([value]) => accessType !== 'subscription' || SUBSCRIPTION_PROVIDERS.includes(value))
                  .map(([value, label]) => ({ value, label }))} />
              </Form.Item>
            </>
          ) : null}
          <Form.Item
            name="label"
            label="Name"
            rules={[{ max: 120 }]}
            extra={newAccount ? 'Optional. Subscription accounts take the signed-in email; others are named after the provider.' : undefined}
          ><Input autoComplete="off" /></Form.Item>
          <Form.Item name="conversationEnabled" label="Use for conversational replies" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="model" label="Balanced model" extra={newAccount ? 'Leave empty for the provider default. You can pick from the account\'s models after adding it.' : 'Use this for a model the list does not show.'}
            rules={[{ pattern: /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, message: 'That is not a model name.' }]}
          ><Input autoComplete="off" /></Form.Item>
          {!editingSubscription ? (
            <>
              <Form.Item
                name="apiKey"
                label={newAccount ? 'API key' : 'Replace API key'}
                rules={newAccount ? [{ required: true }] : []}
                extra={newAccount ? undefined : 'Leave empty to keep the current key.'}
              ><Input.Password autoComplete="new-password" /></Form.Item>
              <Form.Item name="endpoint" label="Endpoint" extra="Optional. Leave empty for the provider default."><Input /></Form.Item>
            </>
          ) : null}
          <Form.Item name="monthlyCallLimit" label="Monthly call limit" extra="Optional. When reached, routed AI requests skip this account until next month.">
            <InputNumber {...LIMIT_INPUT} placeholder="No limit" />
          </Form.Item>
          <Form.Item name="monthlyTokenLimit" label="Monthly token limit" extra="Optional. Input and output tokens together, as the provider reports them.">
            <InputNumber {...LIMIT_INPUT} placeholder="No limit" />
          </Form.Item>
          <Form.Item name="contextTokens" label="Context size (tokens)"
            extra="Optional. The largest prompt this model takes. Leave empty for 2,048 on a local model or 128,000 on a cloud one; requests that do not fit skip the account.">
            <InputNumber min={256} max={10_000_000} precision={0} style={{ width: 180 }} placeholder="Default" />
          </Form.Item>
        </Form>
      </Modal>
      {signingIn ? <SignInModal account={signingIn} onClose={() => { setSigningIn(null); void load(); }} /> : null}
    </div>
  );
}
