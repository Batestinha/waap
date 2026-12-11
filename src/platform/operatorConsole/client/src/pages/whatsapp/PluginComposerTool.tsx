import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, Space, Tag, Typography } from 'antd';
import { Bell, Calendar, CloudSun, FileText, ListChecks, MapPin, Newspaper, Puzzle, Sparkles, X } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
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
 * A plugin's composer tool, drawn by the host above the message box (R2). The plugin answers with a draft; the operator
 * puts it in the message box, can still edit it there, and sends it as usual.
 */
export function PluginComposerTool(props: {
  tool: ChatSurfaceComposerTool;
  runtimeBindingId: string;
  chatId: string;
  senderName?: string;
  onClose: () => void;
  onUse: (draft: ComposerDraft) => void;
}): ReactElement {
  const { tool } = props;
  const fields = Object.entries(tool.input.properties ?? {});
  const [values, setValues] = useState<Record<string, unknown>>(() => ({ ...(defaultForSchema(tool.input) as Record<string, unknown> ?? {}), ...tool.defaults }));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [result, setResult] = useState<ComposerDraftResult | null>(null);
  useEffect(() => { setResult(null); setFailure(''); }, [tool.pluginId, tool.id, props.chatId]);
  const prepare = async () => {
    setBusy(true); setFailure('');
    try {
      setResult(await api<ComposerDraftResult>('/api/v1/operator-console/chat-surfaces/draft', { method: 'POST', bodyJson: {
        runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, pluginId: tool.pluginId, toolId: tool.id, input: values } }));
    } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); }
  };
  return <section className="plugin-tool-panel" aria-label={`${tool.pluginName}: ${tool.label}`}>
    <header className="plugin-tool-head">
      <span className="plugin-tool-icon"><ComposerToolIconView icon={tool.icon} size={18} /></span>
      <span className="plugin-tool-title"><strong>{tool.label}</strong>{tool.description ? <span>{tool.description}</span> : null}</span>
      <Tag className="plugin-badge"><Puzzle size={11} aria-hidden /> {tool.pluginName}</Tag>
      <Button type="text" size="small" aria-label="Close tool" icon={<X size={16} />} onClick={props.onClose} />
    </header>
    {result ? <div className="plugin-tool-result">
      <DraftPreview draft={result.draft} />
      {result.note ? <Typography.Text type="secondary" className="plugin-tool-note">{result.note}</Typography.Text> : null}
      <Space wrap>
        <Button type="primary" onClick={() => props.onUse(result.draft)}>Put in message box</Button>
        <Button onClick={() => setResult(null)}>Change answers</Button>
      </Space>
    </div> : <div className="plugin-tool-form">
      {fields.map(([name, schema]) => <label key={name} className="plugin-tool-field">
        <span>{schema.label ?? name}{schema.required ? ' *' : ''}</span>
        <SchemaValueInput schema={schema} value={values[name]} path={[name]}
          onChange={value => setValues(current => ({ ...current, [name]: value }))}
          onCommit={value => setValues(current => ({ ...current, [name]: value }))} />
      </label>)}
      <Space wrap><Button type="primary" loading={busy} onClick={() => void prepare()}>Prepare message</Button></Space>
    </div>}
    {failure ? <Alert showIcon type="error" message={failure} /> : null}
    <footer className="plugin-tool-foot">{tool.pluginName} prepares the message{props.senderName ? ` for ${props.senderName}` : ''}. Nothing is sent until you press Send.</footer>
  </section>;
}

function DraftPreview(props: { draft: ComposerDraft }): ReactElement {
  const { draft } = props;
  if (draft.kind === 'poll') return <div className="plugin-draft is-poll"><strong>{draft.question}</strong>
    <ul>{draft.options.map(option => <li key={option}>{option}</li>)}</ul>
    <span>Poll · {draft.multipleAnswers ? 'several answers' : 'one answer'}</span></div>;
  if (draft.kind === 'event') return <div className="plugin-draft is-event"><strong>{draft.title}</strong>
    <span>{new Date(draft.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}{draft.endsAt ? ` – ${new Date(draft.endsAt).toLocaleTimeString([], { timeStyle: 'short' })}` : ''}</span>
    {draft.description ? <p>{draft.description}</p> : null}<span>WhatsApp event</span></div>;
  if (draft.kind === 'location') return <div className="plugin-draft is-location"><strong>{draft.name ?? 'Location'}</strong>
    <span>{draft.latitude.toFixed(5)}, {draft.longitude.toFixed(5)}</span></div>;
  return <div className="plugin-draft is-text">{draft.text}</div>;
}
