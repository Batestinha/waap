import { useFeedback, InputNumber, Switch, BodyParagraph } from "#ui";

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

export function PersonalitySemanticHumour({ state, disabled, change }: {
  state: State;
  disabled: boolean;
  change: (mode: string, extra?: Record<string, unknown>) => Promise<boolean>;
}) {
  const id = useId();
  const { dialogs } = useFeedback();
  const { config } = state;

  function save(patch: Partial<Config>) {
    const next = { ...config, ...patch };
    const opensCloud = !state.cloudAllowed && next.mode === 'semantic' && next.dailyEscalations > 0 && next.monthlyEscalations > 0;
    if (!opensCloud) return void change('SEMANTIC_HUMOUR', { config: patch });
    dialogs.confirm({
      title: 'Allow cloud processing for this Bot Profile?',
      content: 'When no local account can classify a remark, a cloud account from AI Routing can receive it with its linked setup. Cloud requests count against both limits. Set a cloud limit to 0 to keep remarks off the cloud.',
      confirm: { label: 'Allow cloud processing', onPress: () => change('SEMANTIC_HUMOUR', { config: patch, confirmCloud: true }) },
    });
  }

  const statuses = {
    deterministic: 'Deterministic only', paused: 'Waiting for active conversation learning',
    unavailable: 'No account in AI Routing can classify humour. Deterministic learning is available.',
    budget: 'Request limit reached. Deterministic learning is available.',
    enabled: state.cloudOnly ? 'Using a cloud account' : 'Semantic processing enabled'
  };
  return <div className="m-setting-rows">
    <SettingRow label="Recognise humour with AI" htmlFor={id + '-mode'}
      help="AI Routing chooses the account. Off uses the built-in rules only.">
      <Switch id={id + '-mode'} checked={config.mode === 'semantic'} disabled={disabled}
        onChange={on => save({ mode: on ? 'semantic' : 'deterministic' })} />
    </SettingRow>
    <BodyParagraph role="status">{statuses[state.status]}</BodyParagraph>
    {state.metrics && <BodyParagraph>
      {state.metrics.queueDepth} queued · {state.metrics.candidates} retained · {state.metrics.accepted} classified as humour
      {' · '}{state.metrics.ambiguous} ambiguous · {state.metrics.rejected} rejected · {state.metrics.errors} provider errors
      {' · '}{state.metrics.cacheHits} cache reuses
      <br />{state.metrics.deterministicEvidence} deterministic and {state.metrics.semanticEvidence} semantic evidence records
      <br />{state.metrics.localToday} local and {state.metrics.cloudToday} cloud requests today
      {' · '}{state.metrics.dailyRemaining} available today · {state.metrics.monthlyRemaining} available this month
      {state.cloudAllowed && <> · {state.metrics.cloudDailyRemaining} cloud requests available today
        {' · '}{state.metrics.cloudMonthlyRemaining} available this month</>}
      <br />{state.metrics.inputTokens} reported input and {state.metrics.outputTokens} reported output tokens in retained results
    </BodyParagraph>}
    {limits.map(([key, label, min, max]) =>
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
