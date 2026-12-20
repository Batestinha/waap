import { useFeedback, Alert, Button, ComboBox, Space, BodyParagraph } from '#ui';
import { useEffect, useState } from 'react';
import { whatsAppPlainText } from '@topomare/archive-ui';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { defaultForSchema, SchemaValueInput } from '../../components/SchemaForm';
import { ResourceView } from '../../components/ResourceView';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ControlSchemaMetadata } from '../../types';
import { isChatMuted, organizeChatActions, requireCompleted, type ConversationState } from './conversationActions';

interface Control {
  id: string;
  label: string;
  description: string;
  dangerous: boolean;
  schema: ControlSchemaMetadata;
  operation?: Record<string, unknown>;
  availability?: { enabled: boolean; reason?: string };
}

interface Capabilities {
  contactControls: Control[];
  chatControls: Control[];
  groupControls: Control[];
  chatState?: ConversationState & { blocked?: boolean };
}

interface MessageMenu {
  message: { providerMessageId: string; type: string };
  actions: { id: string; label: string; expectedState?: string | null }[];
  contentAvailable?: boolean;
}

export function ProviderOperationsPanel(props: { runtimeBindingId: string; chatId: string; target: 'contact' | 'chat' | 'group' }) {
  const { dialogs } = useFeedback();
  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [selected, setSelected] = useState('');
  const [value, setValue] = useState<unknown>({});
  const [result, setResult] = useState<unknown>();
  const [error, setError] = useState('');
  const [messages, setMessages] = useState<Array<{ value: string; label: string }>>([]);
  const [messageId, setMessageId] = useState('');
  const [messageMenu, setMessageMenu] = useState<MessageMenu>();
  const [participants, setParticipants] = useState<Array<{ value: string; label: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const { runtimeBindingId, chatId, target } = props;

  useEffect(() => {
    setSelected('');
    setMessageId('');
    setMessageMenu(undefined);
    setResult(undefined);
    setCapabilities(undefined);
    setMessages([]);
    setParticipants([]);
    setError('');
    const controller = new AbortController();
    const params = { runtimeBindingId, chatId };
    void api<Capabilities>(withQueryParams('/api/v1/whatsapp/capabilities', { ...params, includeChatState: 'true' }), { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setCapabilities(data); })
      .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    if (target === 'chat') {
      void api<{ items: unknown[] }>(withQueryParams('/api/v1/chat/archive/messages', { ...params, pageSize: 100 }), { signal: controller.signal })
        .then(data => {
          if (!controller.signal.aborted) setMessages(asArray(data.items).map(asRecord).flatMap(row => {
            const id = stringValue(row.searchDocumentId);
            const summary = whatsAppPlainText(stringValue(row.bodyPreview) || stringValue(row.messageType, 'Message'));
            return id ? [{ value: id, label: `${summary} · ${stringValue(row.timestamp)}` }] : [];
          }));
        }).catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    }
    return () => controller.abort();
  }, [runtimeBindingId, chatId, target]);

  const capabilitiesLoaded = capabilities !== undefined;
  useEffect(() => {
    setMessageMenu(undefined);
    if (!capabilitiesLoaded || !messageId) return;
    const controller = new AbortController();
    const path = withQueryParams('/api/v1/whatsapp/message-menu', { runtimeBindingId, chatId, messageId });
    void api<MessageMenu>(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setMessageMenu(data); })
      .catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)); });
    return () => controller.abort();
  }, [runtimeBindingId, chatId, capabilitiesLoaded, messageId, revision]);

  const state = capabilities?.chatState;
  const { archive, pin, reading } = organizeChatActions(state);
  const relevantChatActions = new Set([archive.kind, pin.kind, isChatMuted(state) ? 'unmute' : 'mute', ...reading.map(action => action.kind)]);
  const pairedChatActions = ['archive', 'unarchive', 'pin', 'unpin', 'mute', 'unmute', 'read', 'unread'];
  const controls = (capabilities?.[`${target}Controls`] ?? []).flatMap(control => {
    if (pairedChatActions.includes(control.id) && !relevantChatActions.has(control.id)) return [];
    if ((state?.blocked === true && control.id === 'block') || (state?.blocked === false && control.id === 'unblock')) return [];
    if (!control.id.startsWith('message:')) return [control];
    if (!messageMenu) return [];
    const action = control.id.slice('message:'.length);
    const menuAction = messageMenu.actions.find(item => item.id === action);
    const extra = messageMenu.contentAvailable !== false && (
      action === 'vote' && ['poll', 'poll_creation'].includes(messageMenu.message.type) ||
      ['favorite-sticker', 'unfavorite-sticker'].includes(action) && messageMenu.message.type === 'sticker'
    );
    if (!menuAction && !extra) return [];
    const { messageId: _messageId, ...properties } = control.schema.properties ?? {};
    return [{ ...control, label: menuAction?.label ?? control.label, schema: { ...control.schema, properties } }];
  });
  const control = controls.find(control => control.id === selected);

  async function run() {
    if (!control || control.availability?.enabled === false) return;
    setBusy(true);
    setError('');
    try {
      const action = control.operation?.action;
      const expectedState = messageMenu?.actions.find(item => item.id === action)?.expectedState;
      const operation = { ...(control.operation ?? { kind: control.id }), ...asRecord(value),
        ...(control.id.startsWith('message:') ? { messageId: messageMenu?.message.providerMessageId, expectedState } : {}) };
      const data = await api(`/api/v1/whatsapp/${target === 'group' ? 'chat' : target}-actions`, {
        method: 'POST', bodyJson: { runtimeBindingId, chatId, confirm: control.dangerous, operation }
      });
      const facts = asRecord(data);
      requireCompleted(facts);
      setResult(data);
      if (control.id === 'group-requests') setParticipants(asArray(data).map(asRecord).map(row => ({
        value: stringValue(row.wid), label: stringValue(row.displayName, stringValue(row.wid))
      })));
      if (target === 'contact' && typeof facts.blocked === 'boolean') {
        const blocked = facts.blocked;
        setCapabilities(current => current && ({ ...current, chatState: { ...current.chatState, blocked } }));
      }
      if (pairedChatActions.includes(control.id)) {
        const current = await api<Capabilities>(withQueryParams('/api/v1/whatsapp/capabilities', { runtimeBindingId, chatId, includeChatState: 'true' }));
        setCapabilities(current);
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      if (control.id.startsWith('message:')) {
        setSelected('');
        setMessageMenu(undefined);
        setRevision(current => current + 1);
      }
      setBusy(false);
    }
  }

  return <Space direction="vertical" size="middle" className="full-width">
    {error ? <Alert withIcon tone="error" title={error} /> : null}
    {target === 'chat' && messages.length ? <ComboBox aria-label="Message" searchable clearable searchField="label"
      placeholder="Choose a message" value={messageId || undefined} disabled={busy} options={messages}
      onChange={id => { setMessageId(id ?? ''); setMessageMenu(undefined); setSelected(''); setError(''); setResult(undefined); }} /> : null}
    <ComboBox aria-label="WhatsApp operation" searchable searchField="label" placeholder="Choose a WhatsApp operation"
      value={control?.id} disabled={busy} onChange={id => {
        setSelected(id ?? ''); setError(''); setResult(undefined);
        setValue(defaultForSchema(controls.find(item => item.id === id)?.schema ?? { type: 'object' }));
      }} options={controls.map(item => ({ value: item.id, label: item.label }))} style={{ minWidth: 260 }} />
    {control ? <>
      <BodyParagraph>{control.description}</BodyParagraph>
      {control.availability?.enabled === false ? <Alert tone="info" title={control.availability.reason || 'Unavailable for this account.'} /> : null}
      <SchemaValueInput disabled={control.availability?.enabled === false || busy} schema={control.schema}
        stringOptionsByPath={{ participantWid: participants }} value={value} onChange={setValue} onCommit={setValue} />
      <Button disabled={control.availability?.enabled === false} busy={busy} destructive={control.dangerous} onClick={() =>
        control.dangerous ? dialogs.confirm({ title: control.label, content: control.description, confirm: { destructive: true, onPress: run } }) : void run()
      }>{control.label}</Button>
    </> : null}
    {result !== undefined ? <ResourceView value={result} /> : null}
  </Space>;
}
