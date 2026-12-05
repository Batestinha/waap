import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Alert, App, Button, Card, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Tag, theme, Typography } from 'antd';
import { RefreshCw, ArrowDown, ArrowUp, GripVertical, KeyRound, LogIn, Play, Plus, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../api/client';
import { AI_ACCOUNTS_API as BASE } from '../../../aiRoutingContract';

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

function AccountRow(props: {
  account: AssistantAccount;
  index: number;
  total: number;
  busy: boolean;
  onMove: (delta: number) => void;
  onToggle: (enabled: boolean) => void;
  onTest: () => void;
  onEdit: () => void;
  onInventory: () => void;
  onSignIn: () => void;
  onModel: (tier: ModelTier, model: string | null) => void;
  onEffort: (effort: string | null) => void;
  onRemove: () => void;
}): ReactElement {
  const { account } = props;
  const sortable = useSortable({ id: account.id });
  const { token } = theme.useToken();
  const health = HEALTH[account.health] ?? HEALTH.untested!;
  return (
    <div
      ref={sortable.setNodeRef}
      style={{ transform: CSS.Transform.toString(sortable.transform), transition: sortable.transition,
        padding: '10px 0', borderBottom: `1px solid ${token.colorBorderSecondary}` }}
    >
      <Space wrap align="center" className="full-width">
        <Button type="text" size="small" aria-label={`Drag ${account.label}`} icon={<GripVertical size={15} />} {...sortable.attributes} {...sortable.listeners} />
        <Typography.Text type="secondary">{props.index + 1}.</Typography.Text>
        <Typography.Text strong>{account.label}</Typography.Text>
        <Tag>{PROVIDER_LABELS[account.provider] ?? account.provider}</Tag>
        <Tag color={account.accessType === 'subscription' ? 'purple' : 'blue'}>{account.accessType === 'subscription' ? 'Subscription' : 'API'}</Tag>
        <Tag color={account.locality === 'local' ? 'cyan' : 'geekblue'}>{account.locality === 'local' ? 'Local' : 'Cloud'}</Tag>
        {account.conversationEnabled === false && <Tag>Excluded from replies</Tag>}
        {modelTiers.map(tier => <Space key={tier} size={4}><Typography.Text>{tier[0]!.toUpperCase() + tier.slice(1)}</Typography.Text>
          <ModelSelect account={account} tier={tier} disabled={props.busy} onSelect={model => props.onModel(tier, model)} /></Space>)}
        <Button size="small" onClick={props.onInventory}>Model inventory</Button>
        <EffortSelect account={account} disabled={props.busy} onSelect={props.onEffort} />
        {account.identity?.email ? <Typography.Text type="secondary">{account.identity.email}</Typography.Text> : null}
        <Tag color={account.enabled ? health.color : 'default'}>{account.enabled ? health.label : 'Inactive'}</Tag>
        {account.enabled && account.lastErrorCode ? <Typography.Text type="secondary">{account.lastErrorCode}</Typography.Text> : null}
      </Space>
      <Space wrap className="full-width" style={{ marginTop: 4 }}>
        <Typography.Text type="secondary">This month: {usageText(account.usage)}, {limitText(account)}</Typography.Text>
        {limitReached(account, account.usage) ? <Tag color="orange">Monthly limit reached</Tag> : null}
        {account.locality === 'local' && account.effectiveContextTokens
          ? <Typography.Text type="secondary">Context {count(account.effectiveContextTokens)} tokens</Typography.Text> : null}
      </Space>
      <Space wrap style={{ marginTop: 6 }}>
        <Switch
          checked={account.enabled}
          disabled={props.busy}
          checkedChildren="Active"
          unCheckedChildren="Inactive"
          aria-label={`${account.label} active`}
          onChange={props.onToggle}
        />
        <Button size="small" aria-label={`Move ${account.label} up`} icon={<ArrowUp size={14} />} disabled={props.busy || props.index === 0} onClick={() => props.onMove(-1)} />
        <Button size="small" aria-label={`Move ${account.label} down`} icon={<ArrowDown size={14} />} disabled={props.busy || props.index === props.total - 1} onClick={() => props.onMove(1)} />
        <Button size="small" icon={<Play size={14} />} disabled={props.busy} onClick={props.onTest}>Test</Button>
        {account.accessType === 'subscription'
          ? <Button size="small" icon={<LogIn size={14} />} disabled={props.busy} onClick={props.onSignIn}>{account.identity ? 'Sign in again' : 'Sign in'}</Button>
          : null}
        <Button size="small" icon={<KeyRound size={14} />} disabled={props.busy} onClick={props.onEdit}>Edit</Button>
        <Popconfirm
          title={`Remove ${account.label}?`}
          description="This deletes its stored credential. It cannot be undone."
          okText="Remove"
          okButtonProps={{ danger: true }}
          onConfirm={props.onRemove}
        >
          <Button size="small" danger icon={<Trash2 size={14} />} disabled={props.busy}>Remove</Button>
        </Popconfirm>
      </Space>
    </div>
  );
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

export function AssistantAccountsPanel(props: { refreshKey: number }): ReactElement {
  const { message } = App.useApp();
  const [accounts, setAccounts] = useState<AssistantAccount[]>([]);
  const [budget, setBudget] = useState<AssistantBudget | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<AssistantAccount | 'new' | null>(null);
  const [inventoryId, setInventoryId] = useState<string>();
  const inventoryAccount = accounts.find(account => account.id === inventoryId);
  const [signingIn, setSigningIn] = useState<AssistantAccount | null>(null);
  const [form] = Form.useForm();
  const accessType = Form.useWatch('accessType', form) as string | undefined;
  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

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
    <InputNumber
      {...LIMIT_INPUT}
      key={`${field}:${budget?.installation[field] ?? 'none'}`}
      aria-label={`Monthly ${label} limit for all accounts`}
      placeholder="No limit"
      addonAfter={label}
      {...(budget?.installation[field] != null ? { defaultValue: budget.installation[field] } : {})}
      disabled={busy || !budget}
      onBlur={(event) => {
        const text = event.target.value.replace(/[^0-9]/g, '');
        saveBudget(field, text ? Number(text) : null);
      }}
      onPressEnter={(event) => (event.target as HTMLInputElement).blur()}
    />
  );
  const installationReached = budget ? limitReached(budget.installation, budget.installation.usage) : false;
  const newAccount = editing === 'new';
  const editingSubscription = editing === 'new' ? accessType === 'subscription' : editing?.accessType === 'subscription';

  return (
    <Card title="AI accounts" extra={<Button icon={<Plus size={15} />} onClick={() => openEditor('new')}>Add account</Button>}>
      <Space direction="vertical" className="full-width">
        <Typography.Text type="secondary">
          Order accounts by preference. Each feature uses the accounts allowed by its task and Shared Settings.
        </Typography.Text>
        {budget ? (
          <Space direction="vertical" size={4} className="full-width">
            <Typography.Text strong>Monthly limit for all accounts together</Typography.Text>
            <Space wrap>
              {budgetInput('monthlyCallLimit', 'calls')}
              {budgetInput('monthlyTokenLimit', 'tokens')}
            </Space>
            <Typography.Text type="secondary">
              This month: {usageText(budget.installation.usage)}. Counts restart on {new Date(budget.resetsAt).toLocaleDateString()}.
            </Typography.Text>
            {budget.features.length ? (
              <Space wrap size={[16, 4]}>
                {budget.features.map((feature) => (
                  <Typography.Text key={feature.pluginId} type="secondary">
                    {FEATURE_LABELS[feature.pluginId] ?? feature.pluginId}: {usageText(feature.usage)}
                  </Typography.Text>
                ))}
              </Space>
            ) : null}
            {budget.tasks?.map(task => <Typography.Text type="secondary" key={JSON.stringify([task.pluginId, task.taskId, task.accountId, task.served, task.model, task.requested, task.effort, task.minimum, task.preferred])}>
              {task.pluginId} / {task.taskId} · {task.requested === task.served ? task.served : task.requested + ' → ' + task.served} · {task.model}{task.effort ? ' · effort ' + task.effort : ''}{task.minimum ? ' · minimum ' + task.minimum : ''}{task.preferred ? ' · preferred ' + task.preferred : ''} · {usageText(task.usage)}
            </Typography.Text>)}
            {installationReached ? <Alert type="warning" showIcon message="The monthly limit for all accounts is reached. New model calls are blocked until the counts restart or the limit is raised." /> : null}
          </Space>
        ) : null}
        {loadError ? <Alert type="error" showIcon message={loadError} /> : null}
        {!loadError && budget && accounts.length === 0 ? <Alert type="warning" showIcon message="Add an account to make models available to AI features." /> : null}
        <DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={[restrictToVerticalAxis]} onDragEnd={onDragEnd}>
          <SortableContext items={accounts.map((account) => account.id)} strategy={verticalListSortingStrategy}>
            {accounts.map((account, index) => (
              <AccountRow
                key={account.id}
                account={account}
                index={index}
                total={accounts.length}
                busy={busy}
                onMove={(delta) => move(index, delta)}
                onToggle={(enabled) => void run(async () => {
                  await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: { enabled } });
                })}
                onTest={() => void test(account)}
                onEdit={() => openEditor(account)}
                onInventory={() => setInventoryId(account.id)}
                onSignIn={() => setSigningIn(account)}
                onEffort={(reasoningEffort) => void run(async () => {
                  await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: { reasoningEffort } });
                  message.success(`${account.label} effort saved. Press Test to check it.`);
                })}
                onModel={(tier, model) => void run(async () => {
                  await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'PATCH', bodyJson: model === '__auto__' ? { automaticTier: tier } : { tierModels: { [tier]: model } } });
                  message.success(`${tier} model saved.`);
                })}
                onRemove={() => void run(async () => {
                  await api(`${BASE}/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
                })}
              />
            ))}
          </SortableContext>
        </DndContext>
      </Space>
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
    </Card>
  );
}
