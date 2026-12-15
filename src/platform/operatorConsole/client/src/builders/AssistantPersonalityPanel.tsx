import { useEffect, useId, useState } from 'react';
import { Alert, Button, Collapse, Input, Popconfirm, Select, Skeleton, Space, Switch, Typography } from '@m3/ui';
import { History, RefreshCw, RotateCcw, Settings, Trash2 } from 'lucide-react';
import { PERSONALITY_HISTORY_GROUP_LIMIT, type ConsolePersonalityState } from '../../../types';
import { api, errorMessage, withQueryParams } from '../api/client';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';
import { Section, SettingRow, StatusLabel } from '../components/modern';
import { StringListInput } from '../components/SchemaForm';
import { PersonalityHabits } from './PersonalityHabits';
import { PersonalityHistoryControls } from './PersonalityHistoryControls';
import { PersonalitySemanticHumour } from './PersonalitySemanticHumour';

export function AssistantPersonalityPanel({ control, context, config }: OperatorControlBuilderProps) {
  const template = control.descriptor.ui.builderEndpoints?.state;
  if (!template || !context.scopeId || !context.runtimeBindingId) return null;
  const endpoint = withQueryParams(template.replace(':scopeId', encodeURIComponent(String(context.scopeId))),
    { runtimeBindingId: String(context.runtimeBindingId) });
  return <ScopePersonality key={endpoint} endpoint={endpoint} replyStyle={config.replyStyle} title={control.descriptor.label} modes={control.descriptor.schema.enum ?? []} />;
}

function ScopePersonality({ endpoint, title, modes, replyStyle }: {
  endpoint: string; title: string; modes: { value: string; label: string }[]; replyStyle: unknown;
}) {
  const id = useId();
  const [state, setState] = useState<ConsolePersonalityState>();
  const [voiceName, setVoiceName] = useState('');
  const [historyVersion, setHistoryVersion] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setNotice('');
    void api<ConsolePersonalityState>(endpoint, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setState(data);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, refresh]);

  async function change(mode: string, extra: Record<string, unknown> = {}) {
    if (!state?.bot.identityId || loading || saving || error) return false;
    setSaving(true);
    setNotice('');
    try {
      const updated = await api<ConsolePersonalityState>(endpoint, { method: 'PATCH', bodyJson: {
        scopeId: state.scope.id, botIdentityId: state.bot.identityId, expected: state.expected, mode,
        ...extra
      } });
      setState(updated);
      if (mode !== 'IMPORT' && mode !== 'SAVE_HISTORY_GROUPS' && mode !== 'LEARN_FROM_CONVERSATIONS' && mode !== 'SEMANTIC_HUMOUR') setHistoryVersion(value => value + 1);
      const notices: Record<string, string> = {
        FORGET: 'Learning cleared and turned off', START_FRESH: 'Started learning with an empty history',
        SEMANTIC_HUMOUR: 'Humour settings saved', IMPORT: 'Historical evidence imported', UNDO_IMPORT: 'History import undone', SAVE_HISTORY_GROUPS: 'History groups saved',
        LEARN_FROM_CONVERSATIONS: updated.conversationLearning ? 'Conversation learning enabled' : 'Conversation learning stopped'
      };
      setNotice(`${notices[mode] ?? 'Learning mode saved'} for ${updated.scope.name}.`);
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      return false;
    } finally {
      setSaving(false);
    }
  }

  const disabled = loading || saving || Boolean(error);
  const modeLabel = modes.find(mode => mode.value === state?.mode)?.label.split(' · ')[0] ?? 'Off';
  return <Section flush className="personality-panel" title={title}
    description={state && <>{state.bot.label} · {state.scope.name}</>}
    actions={<Space wrap>
      {state?.bot.identityId && <StatusLabel tone={state.mode === 'ACTIVE' ? 'ok' : state.mode === 'REVIEW' ? 'info' : 'neutral'}>{modeLabel}</StatusLabel>}
      <Button icon={<RefreshCw size={14} />} loading={loading && Boolean(state)} disabled={saving || loading}
        onClick={() => setRefresh(value => value + 1)}>Refresh</Button>
    </Space>}>
    {error && <Alert type="error" showIcon message={error} />}
    {loading && !state && <Skeleton active paragraph={{ rows: 3 }} />}
    {state && (!state.bot.identityId ? <Alert type="info" message="Connect this bot to WhatsApp to establish its identity." /> : <>
      {state.library && <Section title="Named personality">
        <SettingRow label="Use for this bot and profile">
          <Select aria-label="Assigned personality" className="full-width" loading={saving} disabled={disabled}
            value={state.library.selectedId ?? ''} showSearch optionFilterProp="label" onChange={value => void change('ASSIGN_VOICE', { voiceId: value || null })}
            options={[{ value: '', label: 'No named personality' }, ...state.library.voices.map(voice => ({ value: voice.id,
              label: voice.name + (voice.uses > 1 ? ' · ' + voice.uses + ' assignments' : '') }))]} />
        </SettingRow>
        <Space.Compact className="full-width personality-actions"><Input placeholder="Personality name" aria-label="Personality name" value={voiceName} maxLength={100}
          onChange={event => setVoiceName(event.target.value)} />
          <Button disabled={disabled || !voiceName.trim()} onClick={async () => { if (await change('CREATE_VOICE', { name: voiceName.trim() })) setVoiceName(''); }}>Create and assign</Button>
          {state.library.selectedId && <Button disabled={disabled || !voiceName.trim()} onClick={async () => { if (await change('RENAME_VOICE', { name: voiceName.trim() })) setVoiceName(''); }}>Rename selected</Button>}
        </Space.Compact>
        {state.library.selectedId && state.library.fields.map(field => {
          const current = state.library!.style && typeof state.library!.style === 'object' ? state.library!.style as Record<string, string> : {};
          return <SettingRow key={field.key} label={field.label}><Select className="full-width" aria-label={field.label} disabled={disabled}
            value={current[field.key] ?? 'default'} options={field.options} onChange={value => void change('VOICE_STYLE', { style: { ...current, [field.key]: value } })} /></SettingRow>;
        })}
      </Section>}
      <PersonalityHabits state={state} replyStyle={state.library ? state.library.style : replyStyle} endpoint={endpoint} version={refresh + historyVersion} />
      {state.conversationLearning && <p className="personality-scan">
        {state.conversationLearning.scanned.toLocaleString()} archive records checked · {state.historyGroupIds.length.toLocaleString()} {state.historyGroupIds.length === 1 ? 'group selected' : 'groups selected'}
      </p>}
      {notice && <Typography.Text role="status">{notice}</Typography.Text>}
      <Collapse ghost className="personality-settings" items={[
        ...(state.semanticHumour ? [{
          key: 'humour', label: 'Humour recognition',
          children: <PersonalitySemanticHumour key={refresh} state={state.semanticHumour} disabled={disabled} change={change} />
        }] : []),
        {
          key: 'learning', label: <span><Settings size={15} />Learning settings</span>,
          children: <div className="m-setting-rows">
            <SettingRow label="Learning mode" htmlFor={id + '-mode'}>
              <Select id={id + '-mode'} className="full-width" value={state.mode} loading={saving} disabled={disabled}
                onChange={mode => void change(mode)}
                options={[...(state.mode === 'OFF' ? [{ value: 'OFF', label: 'Off', disabled: true }] : []),
                  ...modes.map(mode => ({ ...mode, disabled: mode.value === 'PAUSED' && !state.expected }))]} />
            </SettingRow>
            <SettingRow label="Learn automatically from group conversations" htmlFor={id + '-automatic'}
              help="Looks for recurring patterns in up to a year of group history and in new group messages. Private chats are excluded.">
              <Switch id={id + '-automatic'} checked={Boolean(state.conversationLearning)}
                disabled={disabled || (!state.conversationLearning && !state.historyGroupIds.length)}
                onChange={enabled => void change('LEARN_FROM_CONVERSATIONS', { enabled })} />
            </SettingRow>
            <SettingRow label="Source groups" htmlFor={id + '-groups'} stacked
              help="Choose enrolled or retired groups for automatic learning and manual history imports.">
              <StringListInput id={id + '-groups'} mode="multiple" disabled={disabled}
                value={state.historyGroupIds} maxCount={PERSONALITY_HISTORY_GROUP_LIMIT} maxTagCount="responsive"
                options={state.groups.map(group => ({
                  value: group.id, label: group.retired ? group.label + ' (Retired)' : group.label, reference: group.id
                }))} onChange={groupIds => void change('SAVE_HISTORY_GROUPS', { groupIds })} />
            </SettingRow>
          </div>
        },
        {
          key: 'history', label: <span><History size={15} />Manual history import</span>,
          children: <PersonalityHistoryControls key={JSON.stringify([refresh, historyVersion, state.historyGroupIds])}
            state={state} endpoint={endpoint} disabled={disabled} change={change} />
        },
        {
          key: 'reset', label: <span><RotateCcw size={15} />Reset learning</span>,
          children: <Space wrap>
            <Popconfirm title={`Start fresh in ${state.scope.name}?`}
              description="Clear learned habits and history imports, then learn again from new group activity. Your reply style settings are kept."
              okText="Start fresh" okButtonProps={{ danger: true }} disabled={disabled}
              onConfirm={() => change('START_FRESH', { confirm: true })}>
              <Button icon={<RotateCcw size={14} />} disabled={disabled}>Start fresh</Button>
            </Popconfirm>
            <Popconfirm title={`Forget learning in ${state.scope.name}?`}
              description="Clear all habits and evidence learned under this Bot Profile and turn learning off."
              okText="Forget learning" okButtonProps={{ danger: true }} disabled={!state.expected || disabled}
              onConfirm={() => change('FORGET', { confirm: true })}>
              <Button danger icon={<Trash2 size={14} />} disabled={!state.expected || disabled}>Forget learning</Button>
            </Popconfirm>
          </Space>
        }
      ]} />
    </>)}
  </Section>;
}
