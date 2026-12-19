import { useFeedback, Input, ComboBox, Space, TextArea } from "#ui";
import { InlinePanel, type PanelHost } from './ChatPanels';
import { FormAnswerFields, formLabel } from './InlineFormEditor';
import { NativeActionsPanel } from './NativeActionsPanel';
import { checkedFormAnswers } from '../../../../../whatsappControls/nativeContent';
import { NativeContentView } from './NativeContentView';
import type { NativeContent } from '../../../../../whatsappControls/nativeContent';
import { useCallback, useRef } from 'react';

import type { MessageMenuLoader } from '@topomare/archive-ui';
import { asArray, asRecord, formatCell } from '../../components/value';
import { requireCompleted } from './conversationActions';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import type { ConversationEntry } from './conversationDirectory';
export interface ReplySelection { messageId:string; sourceChatId:string; targetChatId:string; author:string; text:string }
export interface EditSelection { messageId:string; chatId:string; runtimeBindingId:string; text:string; save(text:string):Promise<unknown> }
interface Menu { nativeContent?:NativeContent;text:string; actions:Array<{id:string;label:string;danger?:boolean;expectedState?:string|null}>; panels?: Array<{ pluginId: string; sectionId: string; contextKey: string; rowId: string }>; message:{providerMessageId:string;chatId:string;sender?:string;senderName:string;text:string} }
export function useMessageMenu(props:{panelHost?:PanelHost;runtimeBindingId:string;entries:ConversationEntry[];open:(chatId:string,label?:string)=>void;reply:(reply:ReplySelection)=>void;edit?:((edit:EditSelection)=>void)|undefined;changed:()=>void}) {
  const {dialogs,toast}=useFeedback();
  const current=useRef(props);current.current=props;
  return useCallback(async(chatId:string,id:string|undefined,context?:Parameters<MessageMenuLoader>[2]):Promise<Awaited<ReturnType<MessageMenuLoader>>>=>{
    const props=current.current;
    const host = props.panelHost;
    const slots = id !== undefined && host?.chatId === chatId && host.runtimeBindingId === props.runtimeBindingId
      ? host.panels.filter(slot => slot.messageLookup && slot.contexts.length === 1).slice(0, 8) : [];
    const panelLookups = slots.map(slot => ({ pluginId: slot.pluginId, sectionId: slot.id, contextKey: slot.contexts[0]!.key }));
    let data: Menu;
    try {
      data = await api<Menu>(withQueryParams('/api/v1/whatsapp/message-menu', {
        runtimeBindingId: props.runtimeBindingId, chatId, ...(id === undefined ? { latestOwn: 'true' } : { messageId: id }),
        panelLookups: panelLookups.length ? JSON.stringify(panelLookups) : undefined
      }));
    } catch (error) {
      // A crew transcript can include messages the sending account never observed.
      if ((context || id === undefined) && error instanceof ApiError && error.status === 404) {
        return { text: context?.text ?? '', actions: [] };
      }
      if (error instanceof ApiError && error.status === 503) {
        toast.error(formLabel('Could not load message actions. Open the menu again to retry.',
          'Não foi possível carregar as ações da mensagem. Abre o menu novamente para tentar de novo.'));
      }
      throw error;
    }
    const matches = new Map<string, () => void>();
    if (host) for (const match of data.panels ?? []) {
      const slot = slots.find(slot => slot.pluginId === match.pluginId && slot.id === match.sectionId && slot.contexts[0]?.key === match.contextKey);
      if (!slot) continue;
      const key = slot.pluginId + '/' + slot.id;
      data.actions.push({ id: key, label: slot.placement === 'polls' ? 'Manage poll' : 'Manage event' });
      matches.set(key, () => dialogs.show({ title: slot.title, width: 720, closable: true,
        content: <InlinePanel host={host} slot={slot} focusRow={match.rowId} /> }));
    }
    const names: Record<string, string> = {
      star: formLabel('Star', 'Marcar com estrela'), unstar: formLabel('Unstar', 'Remover estrela'),
      'pin-message': formLabel('Pin', 'Fixar'), 'unpin-message': formLabel('Unpin', 'Desafixar'),
      keep: formLabel('Keep', 'Conservar'), unkeep: formLabel('Stop keeping', 'Deixar de conservar'),
      'fill-form': formLabel('Fill in form', 'Preencher formulário'), 'event.rsvp': formLabel('Respond to event', 'Responder ao evento'),
      'event.edit': formLabel('Edit event', 'Editar evento'), 'event.cancel': formLabel('Cancel event', 'Cancelar evento')
    };
    const run=async(action:string,value:Record<string,unknown>={},reportError=true)=>{
      try {
        if (current.current.runtimeBindingId !== props.runtimeBindingId) {
          throw new Error(formLabel('The selected account changed.', 'A conta selecionada mudou.'));
        }
        const expectedState = data.actions.find(item => item.id === action)?.expectedState;
        const result = await api<{ completed?: boolean; state?: 'recorded' | 'unknown' } | unknown[]>('/api/v1/whatsapp/chat-actions', { method: 'POST', bodyJson: {
          runtimeBindingId: props.runtimeBindingId, chatId, confirm: action.startsWith('delete-'),
          operation: { kind: 'message', messageId: data.message.providerMessageId, action, expectedState, ...value }
        } });
        if (!Array.isArray(result)) {
          requireCompleted(result);
          if (result.state === 'unknown') toast.info(formLabel('WhatsApp accepted the change. The new state is unavailable.',
            'O WhatsApp aceitou a alteração. O novo estado está indisponível.'));
        }
        if (action !== 'info' && action !== 'reactions') props.changed();
        return result;
      }
      catch(error){if(reportError)toast.error(errorMessage(error));throw error;}
    };
    return {text:data.text,actions:data.actions.map(action=>({...action,label:names[action.id]??action.label,run:()=>{
      if (matches.has(action.id)) return matches.get(action.id)!();
      if(action.id==='reply' || action.id==='reply-private'){
        const requestedTarget=action.id==='reply-private'?data.message.sender:chatId;if(!requestedTarget)return;
        const target=props.entries.find(entry=>entry.id===requestedTarget||entry.aliases?.includes(requestedTarget))?.id??requestedTarget;
        props.reply({messageId:data.message.providerMessageId,sourceChatId:chatId,targetChatId:target,author:data.message.senderName,text:data.text});props.open(target,action.id==='reply-private'?data.message.senderName:undefined);return;
      }
      if(action.id==='message-user'){if(data.message.sender)props.open(data.message.sender,data.message.senderName);return;}
      if(action.id==='react') {let emoji='';const dialog=dialogs.confirm({title:'React to message',content:<Space wrap>{['👍','❤️','😂','😮','😢','🙏'].map(value=><button className="message-reaction-choice" key={value} aria-label={`React ${value}`} onClick={()=>{void run('react',{emoji:value}).then(()=>dialog.destroy()).catch(()=>{});}}>{value}</button>)}<Input aria-label="Custom reaction" placeholder="Or enter an emoji" onChange={event=>{emoji=event.target.value;}} maxLength={32}/></Space>,confirm: { onPress: ()=>{if(!emoji)throw new Error('Choose a reaction.');return run('react',{emoji});} }});return;}
      if(action.id==='forward'){let destination='';dialogs.confirm({title:'Forward message',content:<ComboBox style={{width:'100%'}} searchable searchField="label" aria-label="Forward destination" placeholder="Choose a conversation" options={props.entries.filter(entry=>entry.kind!=='community').map(entry=>({value:entry.id,label:entry.title}))} onChange={value=>{destination=value;}}/>,confirm: { onPress: ()=>{if(!destination)throw new Error('Choose a conversation.');return run('forward',{destinationChatId:destination});} }});return;}
      if(action.id==='fill-form' && data.nativeContent?.kind==='form-offer') {
        const form=data.nativeContent.prompt;
        const requestId=crypto.randomUUID();
        let answers:Record<string,string|string[]>={};
        dialogs.confirm({title:form.title,confirm: { label: formLabel('Submit','Enviar'), onPress: async()=>{
            if(current.current.runtimeBindingId!==props.runtimeBindingId) throw new Error(formLabel('The selected account changed.','A conta selecionada mudou.'));
            try {checkedFormAnswers(form,answers);} catch {const msg=formLabel('Choose an answer for each question.','Escolhe uma resposta para cada pergunta.');toast.error(msg);throw new Error(msg);}
            try {
              await api('/api/v1/whatsapp/messages',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId:data.message.chatId,requestId,content:{kind:'native-form-response',parentMessageId:data.message.providerMessageId,answers}}});
              props.changed();
            } catch(error){toast.error(errorMessage(error));throw error;}
          } },cancelLabel:formLabel('Cancel','Cancelar'),
          content:<FormAnswerFields form={form} onChange={value=>{answers=value;}}/>,});return;
      }
      if(action.id.startsWith('event.')) {
        const dialog=dialogs.show({title:names[action.id],actions:null,
          content:<NativeActionsPanel runtimeBindingId={props.runtimeBindingId} chatId={chatId} event={{action:action.id,messageId:data.message.providerMessageId}} onQueued={()=>{dialog.destroy();props.changed();}}/>});return;
      }
      if(action.id==='native-content' && data.nativeContent) {
        dialogs.show({title:action.label,content:<NativeContentView content={data.nativeContent}/>});return;
      }
      if(action.id==='pin-message'){let durationSeconds=86400;dialogs.confirm({title:'Pin message',content:<ComboBox aria-label="Pin duration" defaultValue={86400} options={[{value:86400,label:'24 hours'},{value:604800,label:'7 days'},{value:2592000,label:'30 days'}]} onChange={value=>{durationSeconds=value;}}/>,confirm: { onPress: ()=>run('pin-message',{durationSeconds}) }});return;}
      if (action.id === 'edit') {
        if (props.edit) {
          props.edit({ messageId: data.message.providerMessageId, chatId, runtimeBindingId: props.runtimeBindingId,
            text: data.text, save: text => run('edit', { text }, false) });
          return;
        }
        let text = data.text;
        dialogs.confirm({ title: 'Edit message', confirm: { label: 'Save', onPress: async () => {
            if (!text.trim()) throw new Error('Enter a message.');
            await run('edit', { text });
          } },
          content: <TextArea aria-label="Message" defaultValue={text} onChange={event => { text = event.target.value; }} />,});
        return;
      }
      if (action.id === 'info' || action.id === 'reactions') {
        void run(action.id).then(result => {
          const values = Array.isArray(result) ? asArray(result) : Object.entries(asRecord(result)).map(([key, value]) => ({ [key]: value }));
          dialogs.show({ title: action.label, content: values.length ? <ul>{values.map((row, index) =>
            <li key={index}>{formatCell(row)}</li>
          )}</ul> : 'WhatsApp returned no details.' });
        }).catch(() => undefined);
        return;
      }
      if(action.danger){dialogs.confirm({title:action.label,content:'Remove this message from WhatsApp? Retained archive copies follow the archive policy.',confirm: { destructive:true, onPress: ()=>run(action.id) },});return;}
      return run(action.id).then(() => undefined);
    }}))};
  },[dialogs,toast]);
}
