import { InlinePanel, type PanelHost } from './ChatPanels';
import { FormAnswerFields, formLabel } from './InlineFormEditor';
import { NativeActionsPanel } from './NativeActionsPanel';
import { checkedFormAnswers } from '../../../../../whatsappControls/nativeContent';
import { NativeContentView } from './NativeContentView';
import type { NativeContent } from '../../../../../whatsappControls/nativeContent';
import { conversationCapabilities } from './conversationCapabilities';
import { useCallback, useRef } from 'react';
import { App, Input, Select, Space } from '@m3/ui';
import type { MessageMenuLoader } from '@topomare/archive-ui';
import { asArray, asRecord, formatCell } from '../../components/value';
import { api, errorMessage, withQueryParams } from '../../api/client';
import type { ConversationEntry } from './conversationDirectory';
export interface ReplySelection { messageId:string; sourceChatId:string; targetChatId:string; author:string; text:string }
interface Menu { nativeContent?:NativeContent;text:string; actions:Array<{id:string;label:string;danger?:boolean}>; message:{providerMessageId:string;chatId:string;sender?:string;senderName:string;text:string} }
export function useMessageMenu(props:{panelHost?:PanelHost;runtimeBindingId:string;entries:ConversationEntry[];open:(chatId:string,label?:string)=>void;reply:(reply:ReplySelection)=>void;changed:()=>void}):MessageMenuLoader {
  const {modal,message}=App.useApp();
  const current=useRef(props);current.current=props;
  return useCallback(async(chatId,id,context)=>{
    const props=current.current;
    let data:Menu;
    if(context){
      const [caps, detail] = await Promise.all([
        conversationCapabilities(props.runtimeBindingId,chatId),
        api<Menu>(withQueryParams('/api/v1/whatsapp/message-menu',{runtimeBindingId:props.runtimeBindingId,chatId,messageId:id})).catch(()=>undefined)
      ]);
      // A crew transcript can include messages the sending account never observed.
      if (!detail) return { text: context.text, actions: [] };
      const actions:Menu['actions']=[];
      if(caps.canSend)actions.push({id:'reply',label:'Reply'});
      if(context.sender&&!context.fromMe&&chatId.endsWith('@g.us'))actions.push({id:'reply-private',label:'Reply privately'},{id:'message-user',label:`Message ${context.senderName}`});
      if(caps.chatActions)actions.push({id:'react',label:'React'},{id:'forward',label:'Forward'});
      if(caps.messageActions?.includes('message:pin-message'))actions.push({id:'pin-message',label:'Pin'});
      if(caps.chatActions)actions.push({id:'star',label:'Star'},{id:'delete-local',label:'Delete for me',danger:true});
      if(caps.messageActions?.includes('message:delete-everyone')&&(context.fromMe||caps.group?.canDeleteMessages))actions.push({id:'delete-everyone',label:'Delete for everyone',danger:true});
      const extraActions = [
        { id: 'unpin-message', label: 'Unpin message' }, { id: 'unstar', label: 'Unstar message' },
        { id: 'keep', label: 'Keep disappearing message' }, { id: 'unkeep', label: 'Stop keeping message' },
        { id: 'reactions', label: 'View reactions' },
        ...(context.fromMe ? [{ id: 'edit', label: 'Edit message' }, { id: 'info', label: 'Delivery information' }] : [])
      ];
      actions.push(...extraActions.filter(action => caps.messageActions?.includes(`message:${action.id}`)));
      actions.push(...(detail?.actions.filter(a=>a.id==='fill-form'||a.id==='native-content'||a.id.startsWith('event.'))??[]));
      data={text:context.text,actions,message:{...context,chatId},...(detail?.nativeContent?{nativeContent:detail.nativeContent}:{})};
    }else data=await api<Menu>(withQueryParams('/api/v1/whatsapp/message-menu',{runtimeBindingId:props.runtimeBindingId,chatId,messageId:id}));
    const host = props.panelHost;
    const matches = new Map<string, () => void>();
    if (host && host.chatId === chatId && host.runtimeBindingId === props.runtimeBindingId && data.message.providerMessageId) {
      await Promise.all(host.panels.filter(slot => slot.messageLookup && slot.contexts.length === 1).map(async slot => {
        const match = await api<{rowId: string | null}>(withQueryParams('/api/v1/operator-console/chat-surfaces/detail', {
          runtimeBindingId: host.runtimeBindingId, chatId, pluginId: slot.pluginId, sectionId: slot.id,
          contextKey: slot.contexts[0]!.key, messageId: data.message.providerMessageId
        })).catch(() => null);
        const rowId = match?.rowId;
        if (!rowId) return;
        const key = slot.pluginId + '/' + slot.id;
        data.actions.push({id: key, label: slot.placement === 'polls' ? 'Manage poll' : 'Manage event'});
        matches.set(key, () => modal.info({ title: slot.title, width: 720, closable: true,
          content: <InlinePanel host={host} slot={slot} focusRow={rowId} /> }));
      }));
    }
    const names:Record<string,string>={'fill-form':formLabel('Fill in form','Preencher formulário'),'event.rsvp':formLabel('Respond to event','Responder ao evento'),'event.edit':formLabel('Edit event','Editar evento'),'event.cancel':formLabel('Cancel event','Cancelar evento')};
    const run=async(action:string,value:Record<string,unknown>={})=>{
      try {
        const result = await api('/api/v1/whatsapp/chat-actions', { method: 'POST', bodyJson: {
          runtimeBindingId: props.runtimeBindingId, chatId, confirm: action.startsWith('delete-'),
          operation: { kind: 'message', messageId: data.message.providerMessageId, action, ...value }
        } });
        if (action !== 'info' && action !== 'reactions') props.changed();
        return result;
      }
      catch(error){message.error(errorMessage(error));throw error;}
    };
    return {text:data.text,actions:data.actions.map(action=>({...action,label:names[action.id]??action.label,run:()=>{
      if (matches.has(action.id)) return matches.get(action.id)!();
      if(action.id==='reply' || action.id==='reply-private'){
        const requestedTarget=action.id==='reply-private'?data.message.sender:chatId;if(!requestedTarget)return;
        const target=props.entries.find(entry=>entry.id===requestedTarget||entry.aliases?.includes(requestedTarget))?.id??requestedTarget;
        props.reply({messageId:data.message.providerMessageId,sourceChatId:chatId,targetChatId:target,author:data.message.senderName,text:data.text});props.open(target,action.id==='reply-private'?data.message.senderName:undefined);return;
      }
      if(action.id==='message-user'){if(data.message.sender)props.open(data.message.sender,data.message.senderName);return;}
      if(action.id==='react') {let emoji='';const dialog=modal.confirm({title:'React to message',content:<Space wrap>{['👍','❤️','😂','😮','😢','🙏'].map(value=><button className="message-reaction-choice" key={value} aria-label={`React ${value}`} onClick={()=>{void run('react',{emoji:value}).then(()=>dialog.destroy()).catch(()=>{});}}>{value}</button>)}<Input aria-label="Custom reaction" placeholder="Or enter an emoji" onChange={event=>{emoji=event.target.value;}} maxLength={32}/></Space>,onOk:()=>{if(!emoji)throw new Error('Choose a reaction.');return run('react',{emoji});}});return;}
      if(action.id==='forward'){let destination='';modal.confirm({title:'Forward message',content:<Select style={{width:'100%'}} showSearch optionFilterProp="label" aria-label="Forward destination" placeholder="Choose a conversation" options={props.entries.filter(entry=>entry.kind!=='community').map(entry=>({value:entry.id,label:entry.title}))} onChange={value=>{destination=value;}}/>,onOk:()=>{if(!destination)throw new Error('Choose a conversation.');return run('forward',{destinationChatId:destination});}});return;}
      if(action.id==='fill-form' && data.nativeContent?.kind==='form-offer') {
        const form=data.nativeContent.prompt;
        const requestId=crypto.randomUUID();
        let answers:Record<string,string|string[]>={};
        modal.confirm({title:form.title,okText:formLabel('Submit','Enviar'),cancelText:formLabel('Cancel','Cancelar'),
          content:<FormAnswerFields form={form} onChange={value=>{answers=value;}}/>,
          onOk:async()=>{
            if(current.current.runtimeBindingId!==props.runtimeBindingId) throw new Error(formLabel('The selected account changed.','A conta selecionada mudou.'));
            try {checkedFormAnswers(form,answers);} catch {const msg=formLabel('Choose an answer for each question.','Escolhe uma resposta para cada pergunta.');message.error(msg);throw new Error(msg);}
            try {
              await api('/api/v1/whatsapp/messages',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId,requestId,content:{kind:'native-form-response',parentMessageId:data.message.providerMessageId,answers}}});
              props.changed();
            } catch(error){message.error(errorMessage(error));throw error;}
          }});return;
      }
      if(action.id.startsWith('event.')) {
        const dialog=modal.info({title:names[action.id],footer:null,
          content:<NativeActionsPanel runtimeBindingId={props.runtimeBindingId} chatId={chatId} event={{action:action.id,messageId:data.message.providerMessageId}} onQueued={()=>{dialog.destroy();props.changed();}}/>});return;
      }
      if(action.id==='native-content' && data.nativeContent) {
        modal.info({title:action.label,content:<NativeContentView content={data.nativeContent}/>});return;
      }
      if(action.id==='pin-message'){let durationSeconds=86400;modal.confirm({title:'Pin message',content:<Select aria-label="Pin duration" defaultValue={86400} options={[{value:86400,label:'24 hours'},{value:604800,label:'7 days'},{value:2592000,label:'30 days'}]} onChange={value=>{durationSeconds=value;}}/>,onOk:()=>run('pin-message',{durationSeconds})});return;}
      if (action.id === 'edit') {
        let text = data.text;
        modal.confirm({ title: 'Edit message', okText: 'Save',
          content: <Input.TextArea aria-label="Message" defaultValue={text} onChange={event => { text = event.target.value; }} />,
          onOk: async () => {
            if (!text.trim()) throw new Error('Enter a message.');
            await run('edit', { text });
          } });
        return;
      }
      if (action.id === 'info' || action.id === 'reactions') {
        void run(action.id).then(result => {
          const values = Array.isArray(result) ? asArray(result) : Object.entries(asRecord(result)).map(([key, value]) => ({ [key]: value }));
          modal.info({ title: action.label, content: values.length ? <ul>{values.map((row, index) =>
            <li key={index}>{formatCell(row)}</li>
          )}</ul> : 'WhatsApp returned no details.' });
        }).catch(() => undefined);
        return;
      }
      if(action.danger){modal.confirm({title:action.label,content:'Remove this message from WhatsApp? Retained archive copies follow the archive policy.',okButtonProps:{danger:true},onOk:()=>run(action.id)});return;}
      return run(action.id).then(() => undefined);
    }}))};
  },[modal,message]);
}
