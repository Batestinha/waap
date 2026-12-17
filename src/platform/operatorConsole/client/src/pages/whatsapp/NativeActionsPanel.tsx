import { useFeedback, Alert, Button, Collapse, Dropdown, Input, Modal, Select, Space, BodyText, BodyParagraph } from "#ui";
import { PluginAttribution } from '../../components/PluginContribution';
import { useEffect, useRef, useState } from 'react';

import { api, errorMessage } from '../../api/client';
import type { ControlSchemaMetadata } from '../../types';
import { SchemaValueInput, defaultForSchema } from '../../components/SchemaForm';
import { Paperclip } from 'lucide-react';
import type { ChatSurfaceComposerTool } from '../../../../chatSurfacesContract';
import { ComposerToolIconView } from './PluginComposerTool';
import { authoredInlineForm, newInlineForm, InlineFormEditor } from './InlineFormEditor';
import { nativePromptSchema } from '../../../../../whatsappControls/nativePrompts';
import type { InlineForm } from '../../../../../whatsappControls/nativeContent';
import { ResourceView } from '../../components/ResourceView';

type Control = {
  id: string;
  route: string;
  location: string;
  label: string;
  schema: ControlSchemaMetadata;
  dangerous: boolean;
  evidence: string;
  requirement?: string;
  unavailableReason?: string;
  enabled: boolean;
};
export function NativeActionsPanel(props: {
  runtimeBindingId: string;
  chatId?: string;
  onQueued?: () => void;
  cloudOnly?: boolean;
  attachments?: {items:Array<{key:string;label:string}>;choose:(id:string)=>void;disabled:boolean};
  /** Plugin composer tools (R2): grouped per plugin under the WhatsApp items, each with the plugin's name. */
  plugins?: {tools:ChatSurfaceComposerTool[];choose:(tool:ChatSurfaceComposerTool)=>void} | undefined;
  event?: {action:string;messageId:string};
}) {
  const { modal } = useFeedback();
  const pt = navigator.language.toLowerCase().startsWith('pt');
  const label = (en: string, portuguese: string) => (pt ? portuguese : en);
  const [controls, setControls] = useState<Control[]>([]);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [albumFiles, setAlbumFiles] = useState<File[]>([]);
  const albumUploads = useRef<string[]>([]);
  const [asset, setAsset] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [result, setResult] = useState<unknown>(null);
  const intent = useRef<string | null>(null);
  const scope = props.runtimeBindingId + '|' + (props.chatId ?? '');
  const currentScope = useRef(scope);
  currentScope.current = scope;
  useEffect(() => {
    let active = true;
    setControls([]);
    setSelected('');
    setAlbumFiles([]);
    albumUploads.current = [];
    setFailure('');
    setResult(null);
    setBusy(false);
    intent.current = null;
    api<{ controls: Control[] }>(
      '/api/v1/whatsapp/native-capabilities?' +
        new URLSearchParams({ runtimeBindingId: props.runtimeBindingId, language: pt ? 'pt' : 'en', ...(props.chatId ? {chatId:props.chatId}:{}) })
    )
      .then((v) => {
        if (!active) return;
        const applicable = v.controls.filter(c => props.event ? c.id === props.event.action
          : props.chatId ? c.location === 'composer' && !c.id.startsWith('event.') : props.cloudOnly ? c.location === 'cloud' : c.location !== 'composer' && c.location !== 'cloud');
        setControls(applicable);
        if (props.event && applicable[0]) selectControl(applicable[0]);
      })
      .catch((e) => {
        if (active) setFailure(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [scope, pt, props.runtimeBindingId, props.chatId, props.event?.action, props.event?.messageId, props.cloudOnly]);
  const key = (c: Control) => c.route + '/' + c.id;
  const control = controls.find((c) => key(c) === selected);
  const change = (value: unknown) => {
    setDraft(value as Record<string, unknown>);
    intent.current = null;
    setResult(null);
  };
  function selectControl(c:Control) {
    setSelected(key(c));
    change(c.id === 'inline-form' ? newInlineForm() : {...defaultForSchema(c.schema) as object,...(props.event ? {messageId:props.event.messageId}:{})});
    setFailure(''); setAsset(null); setAlbumFiles([]); albumUploads.current=[];
  }
  async function run() {
    if (!control?.enabled || busy) return;
    const savedScope = scope;
    const requestId = intent.current ?? crypto.randomUUID();
    intent.current = requestId;
    setBusy(true);
    setFailure('');
    setResult(null);
    try {
      const data = { ...draft };
      for (const [name, field] of Object.entries(control.schema.properties ?? {})) {
        if (!field.required && data[name] === '') delete data[name];
      }
      if (control.id === 'submission') {
        const url =
          '/api/v1/whatsapp-accounts/' +
          encodeURIComponent(props.runtimeBindingId) +
          '/cloud-flows/submissions/' +
          encodeURIComponent(String(data.requestId));
        const receipt = await api<unknown>(url);
        if (currentScope.current === savedScope) setResult(receipt);
        return;
      }
      if (control.route === 'cloud' && control.id === 'upload') {
        if (!asset || asset.size > 1024 * 1024)
          throw new Error(
            label('Choose a Flow asset up to 1 MiB.', 'Escolhe um ficheiro de Flow até 1 MiB.')
          );
        data.asset = JSON.parse(await asset.text());
      }
      if (control.id === 'album') {
        if (
          albumFiles.length < 2 ||
          albumFiles.length > 10 ||
          albumFiles.some((file) => file.size > 8 * 1024 * 1024)
        )
          throw new Error(
            label(
              'Choose 2–10 images or videos, up to 8 MiB each.',
              'Escolhe 2 a 10 imagens ou vídeos, até 8 MiB cada.'
            )
          );
        for (const file of albumFiles.slice(albumUploads.current.length)) {
          const query = new URLSearchParams({
            runtimeBindingId: props.runtimeBindingId,
            filename: file.name,
            mimeType: file.type
          });
          const stored = await api<{ id: string }>('/api/v1/whatsapp/attachments?' + query, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: file
          });
          if (currentScope.current !== savedScope) return;
          albumUploads.current.push(stored.id);
        }
        data.attachmentIds = [...albumUploads.current];
      }
      const action = control.id === 'inline-form' ? authoredInlineForm(draft as unknown as InlineForm) : { ...data, kind: control.id };
      if (control.id === 'inline-form' && !nativePromptSchema.safeParse(action).success)
        throw new Error(label('Enter a title, instructions, and text for every question and option.', 'Preenche o título, as instruções, as perguntas e as opções.'));
      const route =
        control.route === 'cloud'
          ? '/api/v1/whatsapp-accounts/' + encodeURIComponent(props.runtimeBindingId) + '/cloud-flows'
          : control.route === 'message' || control.route === 'web'
            ? '/api/v1/whatsapp/messages'
            : '/api/v1/whatsapp/account-operations';
      const body =
        control.route === 'cloud'
          ? { requestId, action }
          : control.route === 'web'
            ? {
                runtimeBindingId: props.runtimeBindingId,
                requestId,
                chatId: props.chatId,
                content: { kind: 'native-web-message', operation: action }
              }
            : control.route === 'message'
              ? {
                  runtimeBindingId: props.runtimeBindingId,
                  requestId,
                  chatId: props.chatId,
                  content: control.id === 'album'
                    ? action
                    : { kind: 'native-prompt', prompt: action }
                }
              : { runtimeBindingId: props.runtimeBindingId, requestId, operation: action };
      const response = await api<unknown>(route, { method: 'POST', bodyJson: body });
      if (currentScope.current !== savedScope) return;
      setResult(control.route === 'cloud' ? { requestId, response } : response);
      intent.current = null;
      if (control.route === 'message' || control.route === 'web') { props.onQueued?.(); if (props.attachments) setSelected(''); }
    } catch (error) {
      if (currentScope.current === savedScope) setFailure(errorMessage(error));
    } finally {
      if (currentScope.current === savedScope) setBusy(false);
    }
  }
  const submit = () => {
    if (control?.dangerous)
      modal.confirm({ title: control.label, okButtonProps: { destructive: true }, onOk: run });
    else void run();
  };
  const editor = <Space direction="vertical" className="full-width">
              {control && !control.enabled && (
                <BodyText type="secondary">
                  {control.unavailableReason ?? (control.requirement === 'cloud-binding'
                    ? label(
                        'This account needs a Meta Cloud number binding.',
                        'Esta conta precisa de uma ligação telefónica à Meta Cloud.'
                      )
                    : label(
                        'Awaiting qualification or account setup.',
                        'A aguardar validação ou configuração da conta.'
                      ))}
                </BodyText>
              )}
              {control?.enabled && (
                <>
                  {control.id === 'published-form' && <BodyParagraph>
                    {label('Enter the ID of a form you have already published. To write new questions in this chat, choose Form.',
                      'Introduz o ID de um formulário que já publicaste. Para escrever novas perguntas nesta conversa, escolhe Formulário.')}
                  </BodyParagraph>}
                  {control.id === 'inline-form' ? <InlineFormEditor form={draft as unknown as InlineForm} onChange={change} disabled={busy}/> : Object.keys(control.schema.properties ?? {}).length > 0 && (
                    <SchemaValueInput
                      schema={props.event ? {...control.schema,properties:Object.fromEntries(Object.entries(control.schema.properties??{}).filter(([k])=>k!=='messageId'))} : control.schema}
                      value={draft}
                      onChange={change}
                      onCommit={change}
                      disabled={busy}
                    />
                  )}
                  {control.route === 'cloud' && control.id === 'upload' && (
                    <Input
                      type="file"
                      accept=".json,application/json"
                      aria-label="Flow JSON"
                      disabled={busy}
                      onChange={(e) => {
                        intent.current = null;
                        setAsset(e.target.files?.[0] ?? null);
                      }}
                    />
                  )}
                  {control.id === 'album' && (
                    <Input
                      type="file"
                      multiple
                      accept="image/jpeg,image/png,video/mp4"
                      disabled={busy}
                      aria-label={control.label}
                      onChange={(event) => {
                        intent.current = null;
                        albumUploads.current = [];
                        setAlbumFiles(Array.from(event.target.files ?? []));
                      }}
                    />
                  )}
                  <Button onClick={submit} busy={busy} destructive={control.dangerous}>
                    {control.label}
                  </Button>
                </>
              )}
              {failure && <Alert type="error" message={failure} />}
              {result !== null && <ResourceView value={result} />}
  </Space>;
  if (props.event) return editor;
  if (props.attachments) {
    const attachments = props.attachments;
    const native = [...attachments.items, ...controls.map(c => ({
        key: key(c),
        label: c.requirement === 'private-chat' ? label('Form · Private chats only', 'Formulário · Só em conversas privadas')
          : c.id === 'inline-form' ? label('Form', 'Formulário') : c.label,
        disabled: !c.enabled,
        ...(c.unavailableReason ? { title: c.unavailableReason } : {})
      }))];
    const pluginTools = props.plugins?.tools ?? [];
    const pluginNames = [...new Map(pluginTools.filter(tool => tool.placement !== 'paperclip').map(tool => [tool.pluginId, tool.pluginName])).entries()];
    const toolKey = (tool: ChatSurfaceComposerTool) => `plugin:${tool.pluginId}:${tool.id}`;
    return <><Dropdown trigger={['click']} overlayClassName="composer-tools-menu" menu={{
      items: pluginTools.length ? [
        { type: 'group' as const, key: 'native', label: <span className="composer-tools-group is-native">WhatsApp</span>, children: native },
        ...pluginTools.filter(tool => tool.placement === 'paperclip').map(tool => ({ key: toolKey(tool),
          icon: <span className="composer-tools-icon"><ComposerToolIconView icon={tool.icon} size={15} /></span>,
          label: <span className="plugin-menu-label">{tool.label}<PluginAttribution name={tool.pluginName} /></span> })),
        ...pluginNames.map(([pluginId, name]) => ({ type: 'group' as const, key: `plugin:${pluginId}`,
          label: <PluginAttribution name={name} />,
          children: pluginTools.filter(tool => tool.pluginId === pluginId && tool.placement !== 'paperclip').map(tool => ({ key: toolKey(tool),
            icon: <span className="composer-tools-icon"><ComposerToolIconView icon={tool.icon} size={15} /></span>,
            label: <span className="composer-tools-item"><span>{tool.label}</span>{tool.description ? <small>{tool.description}</small> : null}</span> })) }))
      ] : native,
      onClick:({key:id})=>{const tool=pluginTools.find(item=>toolKey(item)===id); if(tool){props.plugins?.choose(tool);return;} const c=controls.find(item=>key(item)===id); if(c) selectControl(c); else attachments.choose(id);}
    }}><Button variant="text" aria-label={label('Attachments and tools','Anexos e ferramentas')} icon={<Paperclip size={22}/>} disabled={attachments.disabled}/></Dropdown>
    <Modal open={Boolean(control)} title={control?.label} footer={null} onCancel={()=>{if(!busy)setSelected('');}}>{editor}</Modal></>;
  }
  return <Collapse items={[{key:'native',label:props.chatId ? label('Interactive messages','Mensagens interativas') : props.cloudOnly ? label('Meta Cloud Flows and templates','Flows e modelos da Meta Cloud') : label('WhatsApp account and Channels','Conta WhatsApp e canais'),
    children:<Space direction="vertical" className="full-width">
              <Select
                showSearch
                optionFilterProp="label"
                disabled={busy}
                className="full-width"
                placeholder={label('Choose an operation', 'Escolhe uma operação')}
                value={selected || undefined}
                options={controls.map((c) => ({ value: key(c), label: c.label }))}
                onChange={(value) => {
                  const c = controls.find((item) => key(item) === value);
                  if (!c) return;
                  selectControl(c);
                }}
              />
      {editor}
    </Space>}]}/>;
}
