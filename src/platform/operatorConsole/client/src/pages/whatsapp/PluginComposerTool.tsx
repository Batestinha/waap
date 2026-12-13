import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, Button, Modal, Select, Tag, Typography } from 'antd';
import { Bell, Calendar, CloudSun, FileText, ListChecks, MapPin, Newspaper, Puzzle, Sparkles } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { ChatComposerOptions } from '../../../../../../../packages/plugin-sdk/src/operator-console-tools';
import { SchemaValueInput, defaultForSchema } from '../../components/SchemaForm';
import type { ChatSurfaceComposerTool, ComposerDraft, ComposerDraftResult, ComposerToolIcon } from '../../../../chatSurfacesContract';

const ICONS: Record<ComposerToolIcon, typeof Puzzle> = {
  calendar: Calendar, 'cloud-sun': CloudSun, newspaper: Newspaper, 'list-checks': ListChecks, 'map-pin': MapPin,
  sparkles: Sparkles, 'file-text': FileText, bell: Bell, puzzle: Puzzle
};

export function ComposerToolIconView(props: { icon: ComposerToolIcon; size?: number }): ReactElement {
  const Icon = ICONS[props.icon] ?? Puzzle;
  return <Icon size={props.size ?? 16} aria-hidden />;
}

/**
 * Prepares a draft in a dialog with a scrollable form and actions kept in view.
 * The operator can edit the result in the main message box before sending.
 */
export function PluginComposerTool(props: {
  tool: ChatSurfaceComposerTool;
  runtimeBindingId: string;
  chatId: string;
  senderName?: string;
  onClose: () => void;
  onAuthLost: () => void;
  onUse: (draft: ComposerDraft) => void;
}): ReactElement {
  const { tool } = props;
  const fields = Object.entries(tool.input.properties ?? {})
    .sort(([, left], [, right]) => Number(Boolean(right.required)) - Number(Boolean(left.required)));
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [result, setResult] = useState<ComposerDraftResult | null>(null);
  const [picked, setPicked] = useState('');
  const contextKey = picked || tool.contextKey;
  const optionState = useOptionalPageData<ChatComposerOptions>(tool.hasOptions && contextKey ? withQueryParams(
    '/api/v1/operator-console/chat-surfaces/draft-options', { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId,
      pluginId: tool.pluginId, toolId: tool.id, contextKey }
  ) : null, 0, props.onAuthLost);
  const values = { ...(defaultForSchema(tool.input) as Record<string, unknown> ?? {}), ...tool.defaults, ...optionState.data?.defaults, ...answers };
  const hasChoices = !Object.entries(optionState.data?.choices ?? {}).some(([name, choices]) =>
    tool.input.properties?.[name]?.required && choices.length === 0);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const selectContext = (key: string) => {
    request.current?.abort();
    request.current = null;
    setPicked(key);
    setAnswers({});
    setResult(null);
    setFailure('');
    setBusy(false);
  };
  const prepare = async () => {
    if (!contextKey || busy) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true); setFailure('');
    try {
      const response = await api<ComposerDraftResult>('/api/v1/operator-console/chat-surfaces/draft', { method: 'POST', signal: controller.signal, bodyJson: {
        runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, pluginId: tool.pluginId, toolId: tool.id, contextKey, input: values } });
      if (!controller.signal.aborted) setResult(response);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(errorMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };
  const missingRequired = fields.some(([name, schema]) =>
    schema.required && (typeof values[name] !== 'string' || !values[name].trim()));
  return <Modal open onCancel={props.onClose}
    title={<div className="plugin-tool-head">
      <span className="plugin-tool-icon"><ComposerToolIconView icon={tool.icon} size={18} /></span>
      <span className="plugin-tool-title"><strong>{tool.label}</strong>{tool.description ? <span>{tool.description}</span> : null}</span>
      <Tag className="plugin-badge"><Puzzle size={11} aria-hidden /> {tool.pluginName}</Tag>
    </div>}
    style={{ top: 'max(12px, 6dvh)' }} width={720}
    styles={{ body: { maxHeight: 'min(60dvh, 30rem)', overflowY: 'auto', padding: '4px' } }}
    footer={result ? [
      <Button key="answers" onClick={() => setResult(null)}>Change answers</Button>,
      <Button key="use" type="primary" onClick={() => props.onUse(result.draft)}>Put in message box</Button>
    ] : [
      <Button key="cancel" onClick={props.onClose}>Cancel</Button>,
      <Button key="prepare" type="primary" loading={busy || optionState.loading}
        disabled={!contextKey || Boolean(optionState.error) || !hasChoices || missingRequired}
        onClick={() => void prepare()}>Prepare message</Button>
    ]}>
    <section className="plugin-tool-panel" aria-label={`${tool.pluginName}: ${tool.label}`}>
      {tool.contextChoices?.length ? <Select aria-label="Community or Bot Profile" placeholder="Choose a community or Bot Profile"
        showSearch optionFilterProp="label" value={contextKey || null} onChange={selectContext}
        options={tool.contextChoices.map(({ key, label }) => ({ value: key, label }))} /> : null}
      {result ? <div className="plugin-tool-result">
        <DraftPreview draft={result.draft} />
        {result.note ? <Typography.Text type="secondary" className="plugin-tool-note">{result.note}</Typography.Text> : null}
      </div> : <div className="plugin-tool-form">
        {optionState.error ? <Alert showIcon type="error" message="Draft choices are unavailable" description={optionState.error}
          action={<Button onClick={optionState.reload}>Retry</Button>} /> : null}
        {!hasChoices ? <Alert showIcon type="info" message="There are no eligible choices for this draft." /> : null}
        {fields.map(([name, schema]) => {
          const choices = optionState.data?.choices[name];
          const change = (value: unknown) => setAnswers(current => ({ ...current, [name]: value }));
          return <label key={name} className="plugin-tool-field">
            <span>{schema.label ?? name}{schema.required ? ' *' : ''}</span>
            {choices ? <Select aria-label={schema.label ?? name} value={typeof values[name] === 'string' ? values[name] as string : null}
              options={choices} showSearch optionFilterProp="label" disabled={busy || !choices.length} onChange={change} />
              : <SchemaValueInput schema={schema} value={values[name]} path={[name]} onChange={change} onCommit={change} />}
          </label>;
        })}
      </div>}
      {failure ? <Alert showIcon type="error" message={failure} /> : null}
      <footer className="plugin-tool-foot">{tool.pluginName} prepares the message{props.senderName ? ` for ${props.senderName}` : ''}. Nothing is sent until you press Send.</footer>
    </section>
  </Modal>;
}

function DraftPreview(props: { draft: ComposerDraft }): ReactElement {
  const { draft } = props;
  if (draft.kind === 'poll') return <div className="plugin-draft is-poll"><strong>{draft.question}</strong>
    <ul>{draft.options.map(option => <li key={option}>{option}</li>)}</ul>
    <span>Poll · {draft.multipleAnswers ? 'several answers' : 'one answer'}</span></div>;
  if (draft.kind === 'event') return <div className="plugin-draft is-event"><strong>{draft.title}</strong>
    <span>{new Date(draft.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{draft.endsAt ? ` – ${new Date(draft.endsAt).toLocaleTimeString([], { timeStyle: 'short' })}` : ''}</span>
    {draft.location ? <span>{draft.location}</span> : null}{draft.description ? <p>{draft.description}</p> : null}<span>WhatsApp event draft</span></div>;
  if (draft.kind === 'location') return <div className="plugin-draft is-location"><strong>{draft.name ?? 'Location'}</strong>
    <span>{draft.latitude.toFixed(5)}, {draft.longitude.toFixed(5)}</span></div>;
  return <div className="plugin-draft is-text">{draft.text}</div>;
}
