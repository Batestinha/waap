import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Collapse, Input, Select, Space, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';
import type { ControlSchemaMetadata } from '../../types';
import { SchemaValueInput, defaultForSchema } from '../../components/SchemaForm';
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
  enabled: boolean;
};
export function NativeActionsPanel(props: {
  runtimeBindingId: string;
  chatId?: string;
  onQueued?: () => void;
}) {
  const { modal } = App.useApp();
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
        new URLSearchParams({ runtimeBindingId: props.runtimeBindingId, language: pt ? 'pt' : 'en' })
    )
      .then((v) => {
        if (active)
          setControls(
            v.controls.filter((c) => (props.chatId ? c.location === 'composer' : c.location !== 'composer'))
          );
      })
      .catch((e) => {
        if (active) setFailure(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [scope, pt, props.runtimeBindingId, props.chatId]);
  const key = (c: Control) => c.route + '/' + c.id;
  const control = controls.find((c) => key(c) === selected);
  const change = (value: unknown) => {
    setDraft(value as Record<string, unknown>);
    intent.current = null;
    setResult(null);
  };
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
      const action = { ...data, kind: control.id };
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
                  content: ['album', 'text-table'].includes(control.id)
                    ? action
                    : { kind: 'native-prompt', prompt: action }
                }
              : { runtimeBindingId: props.runtimeBindingId, requestId, operation: action };
      const response = await api<unknown>(route, { method: 'POST', bodyJson: body });
      if (currentScope.current !== savedScope) return;
      setResult(control.route === 'cloud' ? { requestId, response } : response);
      intent.current = null;
      if (control.route === 'message' || control.route === 'web') props.onQueued?.();
    } catch (error) {
      if (currentScope.current === savedScope) setFailure(errorMessage(error));
    } finally {
      if (currentScope.current === savedScope) setBusy(false);
    }
  }
  const submit = () => {
    if (control?.dangerous)
      modal.confirm({ title: control.label, okButtonProps: { danger: true }, onOk: run });
    else void run();
  };
  return (
    <Collapse
      items={[
        {
          key: 'native',
          label: props.chatId
            ? label('Interactive messages', 'Mensagens interativas')
            : label('WhatsApp account, Channels and Flows', 'Conta WhatsApp, canais e Flows'),
          children: (
            <Space direction="vertical" className="full-width">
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
                  setSelected(key(c));
                  change(defaultForSchema(c.schema));
                  setFailure('');
                  setAsset(null);
                  setAlbumFiles([]);
                  albumUploads.current = [];
                }}
              />
              {control && (
                <Typography.Text type="secondary">
                  {control.evidence === 'fixture'
                    ? label('Observed in a fixture test', 'Observado num teste com contas de ensaio')
                    : control.evidence === 'platform'
                      ? label('Standard text message', 'Mensagem de texto normal')
                      : label('Source implementation', 'Implementação no código-fonte')}
                </Typography.Text>
              )}
              {control && !control.enabled && (
                <Typography.Text type="secondary">
                  {control.requirement === 'cloud-binding'
                    ? label(
                        'This account needs a Meta Cloud phone binding.',
                        'Esta conta precisa de uma ligação telefónica à Meta Cloud.'
                      )
                    : label(
                        'Awaiting qualification or account setup.',
                        'A aguardar validação ou configuração da conta.'
                      )}
                </Typography.Text>
              )}
              {control?.enabled && (
                <>
                  {Object.keys(control.schema.properties ?? {}).length > 0 && (
                    <SchemaValueInput
                      schema={control.schema}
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
                  <Button onClick={submit} loading={busy} danger={control.dangerous}>
                    {control.label}
                  </Button>
                </>
              )}
              {failure && <Alert type="error" message={failure} />}
              {result !== null && <ResourceView value={result} />}
            </Space>
          )
        }
      ]}
    />
  );
}
