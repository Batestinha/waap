import { useFeedback, Alert, Button, ComboBox, Space, BodyParagraph } from "#ui";
import { useEffect, useState } from 'react';

import { whatsAppPlainText } from '@topomare/archive-ui';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { defaultForSchema, SchemaValueInput } from '../../components/SchemaForm';
import { ResourceView } from '../../components/ResourceView';
import { asArray, asRecord, stringValue } from '../../components/value';
import type { ControlSchemaMetadata } from '../../types';
interface Control {id:string;label:string;description:string;dangerous:boolean;schema:ControlSchemaMetadata;operation?:Record<string,unknown>;availability?:{enabled:boolean;reason?:string}}
export function ProviderOperationsPanel(props:{runtimeBindingId:string;chatId:string;target:'contact'|'chat'|'group'}) {
  const {dialogs} = useFeedback();
  const [controls,setControls] = useState<Control[]>([]);
  const [selected,setSelected] = useState('');
  const [value,setValue] = useState<unknown>({});
  const [result,setResult] = useState<unknown>();
  const [error,setError] = useState('');
  const [messageOptions,setMessageOptions] = useState<Array<{value:string;label:string}>>([]);
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    setSelected('');setValue({});setResult(undefined);setError('');
    const controller = new AbortController();
    void api<{contactControls:Control[];chatControls:Control[];groupControls:Control[]}>(withQueryParams('/api/v1/whatsapp/capabilities',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId}),{signal:controller.signal}).then(data => setControls(props.target === 'contact' ? data.contactControls : props.target === 'group' ? data.groupControls : data.chatControls)).catch(error => {if(!controller.signal.aborted)setError(errorMessage(error));});
    if(props.target === 'chat')void api<{items:unknown[]}>(withQueryParams('/api/v1/chat/archive/messages',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,pageSize:100}),{signal:controller.signal}).then(data => setMessageOptions(asArray(data.items).map(asRecord).map(row => ({value:stringValue(row.waMsgId),label:`${whatsAppPlainText(stringValue(row.bodyPreview) || stringValue(row.messageType,'Message'))} · ${stringValue(row.timestamp)}`})))).catch(() => {});
    return () => controller.abort();
  },[props.runtimeBindingId,props.chatId,props.target]);
  const control=controls.find(control => control.id === selected);
  const run = async () => {
    if(!control || control.availability?.enabled === false)return;
    setBusy(true);setError('');
    try {
      const data = await api(`/api/v1/whatsapp/${props.target === 'group' ? 'chat' : props.target}-actions`,{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,confirm:control.dangerous,operation:{...(control.operation ?? {kind:control.id}),...(value as object)}}});
      setResult(data);if(control.id === 'group-requests')setMessageOptions(asArray(data).map(asRecord).map(row=>({value:stringValue(row.wid),label:`${stringValue(row.wid)} · ${stringValue(row.requestedAt)}`})));
    } catch(error) {setError(errorMessage(error));} finally {setBusy(false);}
  };
  return <Space direction="vertical" size="middle" className="full-width">
    {error ? <Alert withIcon tone="error" title={error} /> : null}
    <ComboBox aria-label="WhatsApp operation" searchable searchField="label" placeholder="Choose a WhatsApp operation" value={selected || undefined} onChange={id => {setSelected(id ?? '');setError('');setValue(defaultForSchema(controls.find(control => control.id === id)?.schema ?? {type:'object'}));setResult(undefined);}} options={controls.map(control => ({value:control.id,label:control.label}))} style={{minWidth:260}} />
    {control ? <><BodyParagraph>{control.description}</BodyParagraph>{control.availability?.enabled === false ? <Alert tone="info" title={control.availability.reason || 'Unavailable for this account.'} /> : null}<SchemaValueInput disabled={control.availability?.enabled === false} schema={control.schema} stringOptionsByPath={{messageId:messageOptions,participantWid:messageOptions}} value={value} onChange={setValue} onCommit={setValue} /><Button disabled={control.availability?.enabled === false} busy={busy} destructive={control.dangerous} onClick={() => control.dangerous ? dialogs.confirm({title:control.label,content:control.description,confirm: { destructive:true, onPress: run },}) : void run()}>{control.label}</Button></> : null}
    {result !== undefined ? <ResourceView value={result} /> : null}
  </Space>;
}
