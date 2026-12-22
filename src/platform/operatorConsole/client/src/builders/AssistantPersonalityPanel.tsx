import { ActionIcon } from '../components/ActionIcon';
import { useEffect, useId, useState } from 'react';
import { Alert, Button, Accordion, Input, ConfirmAction, ComboBox, Skeleton, Space, Switch, BodyText, ButtonGroup } from '#ui';
import { History, RotateCcw } from "../components/ActionSymbols";
import { Settings, Trash2 } from "#ui/icons";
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
  if (!template || !context.profileId || !context.runtimeBindingId) return null;
  // 1.1.4 shipped only the state template.
  const units = control.descriptor.ui.builderEndpoints?.units ?? template.replace(':unitId', ':profileId') + '/units';
  const profile = units.replace(':profileId', encodeURIComponent(String(context.profileId)));
  const binding = String(context.runtimeBindingId);
  return <UnitPicker key={profile + binding} list={withQueryParams(profile, { runtimeBindingId: binding })}
    render={unit => <UnitPersonality key={unit} endpoint={withQueryParams(template.replace(':unitId', encodeURIComponent(unit)),
      { runtimeBindingId: binding })} replyStyle={config.replyStyle} title={control.descriptor.label} modes={control.descriptor.schema.enum ?? []} />} />;
}

function UnitPicker({ list, render }: { list: string; render: (unit: string) => React.ReactNode }) {
  const [units, setUnits] = useState<Array<{ id: string; name: string }>>();
  const [choice, setChoice] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<Array<{ id: string; name: string }>>(list, { signal: controller.signal }).then(setUnits)
      .catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)); });
    return () => controller.abort();
  }, [list]);
  if (error) return <Alert tone="error" title={error} />;
  if (!units) return <Skeleton />;
  if (!units.length) return <Alert tone="info" title="This bot has no units using this profile." />;
  const selected = choice ?? units[0]!.id;
  return <><SettingRow label="Management unit"><ComboBox className="full-width" aria-label="Management unit" searchable
    searchField="label" value={selected} onChange={setChoice} options={units.map(u => ({ value: u.id, label: u.name }))} /></SettingRow>
    {render(selected)}</>;
}

function UnitPersonality({ endpoint, title, modes, replyStyle }: {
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
        profileId: state.scope.id, botIdentityId: state.bot.identityId, expected: state.expected, mode,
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
      <Button icon={<ActionIcon name="refresh" />} busy={loading && Boolean(state)} disabled={saving || loading}
        onClick={() => setRefresh(value => value + 1)}>Refresh</Button>
    </Space>}>
    {error && <Alert tone="error" withIcon title={error} />}
    {loading && !state && <Skeleton paragraph={{ rows: 3 }} />}
    {state && (!state.bot.identityId ? <Alert tone="info" title="Connect this bot to WhatsApp to establish its identity." /> : <>
      {state.voice && <Section title={state.voice.name ?? 'Voice for this bot and unit'}>
        <ButtonGroup className="full-width personality-actions"><Input placeholder="Personality name" aria-label="Personality name" value={voiceName} maxLength={100}
          onChange={event => setVoiceName(event.target.value)} />
          {!state.expected && <Button disabled={disabled || !voiceName.trim()} onClick={async () => { if (await change('CREATE_VOICE', { name: voiceName.trim() })) setVoiceName(''); }}>Create voice</Button>}
          {state.expected && <Button disabled={disabled || !voiceName.trim()} onClick={async () => { if (await change('RENAME_VOICE', { name: voiceName.trim() })) setVoiceName(''); }}>Rename voice</Button>}
        </ButtonGroup>
        {state.expected && state.voice.fields.map(field => {
          const current = state.voice!.style && typeof state.voice!.style === 'object' ? state.voice!.style as Record<string, string> : {};
          return <SettingRow key={field.key} label={field.label}><ComboBox className="full-width" aria-label={field.label} disabled={disabled}
            value={current[field.key] ?? 'default'} options={field.options} onChange={value => void change('VOICE_STYLE', { style: { ...current, [field.key]: value } })} /></SettingRow>;
        })}
      </Section>}
      <PersonalityHabits state={state} replyStyle={state.voice ? state.voice.style : replyStyle} endpoint={endpoint} version={refresh + historyVersion} />
      {state.conversationLearning && <p className="personality-scan">
        {state.conversationLearning.scanned.toLocaleString()} archive records checked · {state.historyGroupIds.length.toLocaleString()} {state.historyGroupIds.length === 1 ? 'group selected' : 'groups selected'}
      </p>}
      {notice && <BodyText role="status">{notice}</BodyText>}
      <Accordion flat className="personality-settings" sections={[
        ...(state.semanticHumour ? [{
          key: 'humour', label: 'Humour recognition',
          children: <PersonalitySemanticHumour key={refresh} state={state.semanticHumour} disabled={disabled} change={change} />
        }] : []),
        {
          key: 'learning', label: <span><Settings size={15} />Learning settings</span>,
          children: <div className="m-setting-rows">
            <SettingRow label="Learning mode" htmlFor={id + '-mode'}>
              <ComboBox id={id + '-mode'} className="full-width" value={state.mode} loading={saving} disabled={disabled}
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
              <StringListInput id={id + '-groups'} optionsOnly disabled={disabled}
                value={state.historyGroupIds} maxCount={PERSONALITY_HISTORY_GROUP_LIMIT}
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
            <ConfirmAction confirm={{ label: "Start fresh", onPress: () => change('START_FRESH', { confirm: true }), destructive: true }} title={`Start fresh in ${state.scope.name}?`}
              detail="Clear learned habits and history imports, then learn again from new eligible activity. Your reply style settings are kept." disabled={disabled}>
              <Button icon={<RotateCcw size={14} />} disabled={disabled}>Start fresh</Button>
            </ConfirmAction>
            <ConfirmAction confirm={{ label: "Forget learning", onPress: () => change('FORGET', { confirm: true }), destructive: true }} title={`Forget learning in ${state.scope.name}?`}
              detail="Clear habits and evidence for this bot and unit and turn learning off." disabled={!state.expected || disabled}>
              <Button destructive icon={<Trash2 size={14} />} disabled={!state.expected || disabled}>Forget learning</Button>
            </ConfirmAction>
          </Space>
        }
      ]} />
    </>)}
  </Section>;
}
