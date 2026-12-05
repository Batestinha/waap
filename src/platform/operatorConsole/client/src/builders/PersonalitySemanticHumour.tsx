import { App, InputNumber, Select, Typography } from 'antd';
import { useId } from 'react';
import type { ConsolePersonalityState } from '../../../types';
import { SettingRow } from '../components/modern';

type State = NonNullable<ConsolePersonalityState['semanticHumour']>;
type Config = State['config'];

const limits = [
  ['dailyRequests', 'Requests per UTC day', 0, 1000],
  ['monthlyRequests', 'Requests per UTC month', 0, 10000],
  ['dailyEscalations', 'Cloud requests per UTC day', 0, 100],
  ['monthlyEscalations', 'Cloud requests per UTC month', 0, 1000],
  ['inputBytes', 'Input bytes per request', 4096, 24576],
  ['outputTokens', 'Output tokens per request', 256, 4096],
  ['batchSize', 'Exchanges per batch', 1, 8],
  ['intervalSeconds', 'Minimum interval in seconds', 15, 3600],
  ['timeoutSeconds', 'Request timeout in seconds', 3, 90],
  ['retries', 'Retries per exchange', 0, 3],
  ['maxCandidates', 'Maximum retained exchanges', 8, 2000],
  ['retentionDays', 'Retention in days', 1, 90],
  ['historyDays', 'Archive lookback in days', 0, 7]
] as const;

function accountOptions(accounts: State['accounts'], provider: 'ollama' | 'openai', selected: string | null) {
  const options = accounts.filter(account => account.provider === provider).map(account => ({
    value: account.id, label: account.label + ' · ' + account.model, disabled: false
  }));
  if (selected && !options.some(option => option.value === selected)) {
    options.push({ value: selected, label: 'Previously selected account is unavailable', disabled: true });
  }
  return options;
}

export function PersonalitySemanticHumour({ state, disabled, change }: {
  state: State;
  disabled: boolean;
  change: (mode: string, extra?: Record<string, unknown>) => Promise<boolean>;
}) {
  const id = useId();
  const { modal } = App.useApp();
  const { config } = state;
  const local = accountOptions(state.accounts, 'ollama', config.localAccountId);
  const cloud = accountOptions(state.accounts, 'openai', config.cloudAccountId);
  const localReady = local.some(option => option.value === config.localAccountId && !option.disabled);
  const cloudReady = cloud.some(option => option.value === config.cloudAccountId && !option.disabled);

  function save(patch: Partial<Config>) {
    const external = (patch.mode ?? config.mode) === 'hybrid' &&
      (patch.mode !== undefined || patch.cloudAccountId !== undefined || patch.localAccountId !== undefined);
    if (!external) return void change('SEMANTIC_HUMOUR', { config: patch });
    modal.confirm({
      title: 'Allow cloud processing for these Shared Settings?',
      content: 'If local classification is unavailable or inconclusive, the selected OpenAI account can receive the eligible remark and its linked setup. Cloud requests count against both limits.',
      okText: 'Allow cloud processing',
      onOk: () => change('SEMANTIC_HUMOUR', { config: patch, confirmCloud: true })
    });
  }

  const statuses = {
    deterministic: 'Deterministic only', paused: 'Waiting for active conversation learning',
    unavailable: 'No eligible classification account. Deterministic learning is available.',
    budget: 'Request limit reached. Deterministic learning is available.',
    enabled: state.cloudReady && !localReady ? 'Using the cloud classification account' : 'Semantic processing enabled'
  };
  return <div className="m-setting-rows">
    <SettingRow label="Local classification account" htmlFor={id + '-local'}>
      <Select id={id + '-local'} className="full-width" value={config.localAccountId ?? undefined} showSearch allowClear={config.mode !== 'local'}
        optionFilterProp="label" placeholder="Optional Ollama account" options={local} disabled={disabled}
        onChange={localAccountId => save({ localAccountId: localAccountId ?? null })} />
    </SettingRow>
    <SettingRow label="Cloud classification account" htmlFor={id + '-cloud'}>
      <Select id={id + '-cloud'} className="full-width" value={config.cloudAccountId ?? undefined} showSearch
        optionFilterProp="label" placeholder="Optional OpenAI account" options={cloud} disabled={disabled}
        onChange={cloudAccountId => save({ cloudAccountId: cloudAccountId ?? null })} />
    </SettingRow>
    <SettingRow label="Humour recognition" htmlFor={id + '-mode'}>
      <Select id={id + '-mode'} className="full-width" value={config.mode} disabled={disabled} options={[
        { value: 'deterministic', label: 'Deterministic only' },
        { value: 'local', label: 'Local semantic classification', disabled: !localReady },
        { value: 'hybrid', label: 'Automatic (local when available, cloud fallback)', disabled: !cloudReady }
      ]} onChange={mode => save({ mode })} />
    </SettingRow>
    <Typography.Paragraph role="status">{statuses[state.status]}</Typography.Paragraph>
    {state.metrics && <Typography.Paragraph>
      {state.metrics.queueDepth} queued · {state.metrics.candidates} retained · {state.metrics.accepted} classified as humour
      {' · '}{state.metrics.ambiguous} ambiguous · {state.metrics.rejected} rejected · {state.metrics.errors} provider errors
      {' · '}{state.metrics.cacheHits} cache reuses
      <br />{state.metrics.deterministicEvidence} deterministic and {state.metrics.semanticEvidence} semantic evidence records
      <br />{state.metrics.localToday} local and {state.metrics.cloudToday} cloud requests today
      {' · '}{state.metrics.dailyRemaining} available today · {state.metrics.monthlyRemaining} available this month
      {config.mode === 'hybrid' && <> · {state.metrics.cloudDailyRemaining} cloud requests available today
        {' · '}{state.metrics.cloudMonthlyRemaining} available this month</>}
      <br />{state.metrics.inputTokens} reported input and {state.metrics.outputTokens} reported output tokens in retained results
    </Typography.Paragraph>}
    {limits.filter(([key]) => config.mode === 'hybrid' || (key !== 'dailyEscalations' && key !== 'monthlyEscalations')).map(([key, label, min, max]) =>
      <SettingRow key={key} label={label} htmlFor={id + '-' + key}>
        <InputNumber id={id + '-' + key} min={min} max={max} precision={0} defaultValue={config[key]} disabled={disabled}
          controls={false} onBlur={event => {
            const text = event.target.value.trim();
            const value = Number(text);
            if (text && Number.isInteger(value) && value >= min && value <= max && value !== config[key]) save({ [key]: value });
          }} />
      </SettingRow>)}
  </div>;
}
