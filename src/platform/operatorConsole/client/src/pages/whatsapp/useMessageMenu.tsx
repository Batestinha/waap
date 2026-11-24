import { conversationCapabilities } from './conversationCapabilities';
import { useCallback, useRef } from 'react';
import { App, Input, Select, Space } from 'antd';
import type { MessageMenuLoader } from '@topomare/archive-ui';
import { authenticationLocale } from '../../api/browser-auth';
import { api, errorMessage, withQueryParams } from '../../api/client';
import type { ConversationEntry } from './conversationDirectory';
export interface ReplySelection { messageId:string; sourceChatId:string; targetChatId:string; author:string; text:string }
interface Menu { text:string; actions:Array<{id:string;label:string;danger?:boolean}>; message:{providerMessageId:string;chatId:string;sender?:string;senderName:string;text:string} }
export function useMessageMenu(props:{runtimeBindingId:string;entries:ConversationEntry[];open:(chatId:string,label?:string)=>void;reply:(reply:ReplySelection)=>void;changed:()=>void}):MessageMenuLoader {
  const {modal,message}=App.useApp();
  const current=useRef(props);current.current=props;
  return useCallback(async(chatId,id,context)=>{
    const props=current.current;
    const locale=authenticationLocale();
    // The sticker check does not need the rest of the menu. Start it immediately.
    const offerPromise=api<{offered?:boolean;label?:string;actionId?:string}>(withQueryParams('/api/v1/whatsapp/sticker-send',{runtimeBindingId:props.runtimeBindingId,chatId,messageId:id,locale})).catch(()=>undefined);
    let data:Menu;
    if(context){
      const caps=await conversationCapabilities(props.runtimeBindingId,chatId);const actions:Menu['actions']=[];
      if(caps.canSend)actions.push({id:'reply',label:'Reply'});
      if(context.sender&&!context.fromMe&&chatId.endsWith('@g.us'))actions.push({id:'reply-private',label:'Reply privately'},{id:'message-user',label:`Message ${context.senderName}`});
      if(caps.chatActions)actions.push({id:'react',label:'React'},{id:'forward',label:'Forward'});
      if(caps.messageActions?.includes('message:pin-message'))actions.push({id:'pin-message',label:'Pin'});
      if(caps.chatActions)actions.push({id:'star',label:'Star'},{id:'delete-local',label:'Delete for me',danger:true});
      if(caps.messageActions?.includes('message:delete-everyone')&&(context.fromMe||caps.group?.canDeleteMessages))actions.push({id:'delete-everyone',label:'Delete for everyone',danger:true});
      data={text:context.text,actions,message:{...context,chatId}};
    }else data=await api<Menu>(withQueryParams('/api/v1/whatsapp/message-menu',{runtimeBindingId:props.runtimeBindingId,chatId,messageId:id}));
    const offer=await offerPromise;
    const actionId=offer?.actionId==='send-sticker-pack'?'send-sticker-pack':offer?.actionId==='send-sticker'?'send-sticker':undefined;
    if(offer?.offered && actionId) data.actions.push({id:actionId,label:offer.label || (actionId==='send-sticker-pack'?(locale==='pt-PT'?'Envia-me este pacote de autocolantes':'Send me this sticker pack'):(locale==='pt-PT'?'Envia-me este autocolante':'Send me this sticker'))});
    const run=async(action:string,value:Record<string,unknown>={})=>{
      try {await api('/api/v1/whatsapp/chat-actions',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId,confirm:action.startsWith('delete-'),operation:{kind:'message',messageId:data.message.providerMessageId,action,...value}}});props.changed();}
      catch(error){message.error(errorMessage(error));throw error;}
    };
    return {text:data.text,actions:data.actions.map(action=>({...action,run:()=>{
      if(action.id==='send-sticker' || action.id==='send-sticker-pack'){
        const failed=action.id==='send-sticker-pack'
          ?(locale==='pt-PT'?'Não foi possível enviar o pacote de autocolantes.':'The sticker pack could not be sent.')
          :(locale==='pt-PT'?'Não foi possível enviar o autocolante.':'The sticker could not be sent.');
        return api<{result?:string}>('/api/v1/whatsapp/sticker-send',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId,messageId:id}}).then(result=>{
          if(result.result!=='sent' && result.result!=='already-sent') throw new Error(failed);
        }).catch(error=>{message.error(errorMessage(error));throw error;});
      }
      if(action.id==='reply' || action.id==='reply-private'){
        const requestedTarget=action.id==='reply-private'?data.message.sender:chatId;if(!requestedTarget)return;
        const target=props.entries.find(entry=>entry.id===requestedTarget||entry.aliases?.includes(requestedTarget))?.id??requestedTarget;
        props.reply({messageId:data.message.providerMessageId,sourceChatId:chatId,targetChatId:target,author:data.message.senderName,text:data.text});props.open(target,action.id==='reply-private'?data.message.senderName:undefined);return;
      }
      if(action.id==='message-user'){if(data.message.sender)props.open(data.message.sender,data.message.senderName);return;}
      if(action.id==='react') {let emoji='';const dialog=modal.confirm({title:'React to message',content:<Space wrap>{['👍','❤️','😂','😮','😢','🙏'].map(value=><button className="message-reaction-choice" key={value} aria-label={`React ${value}`} onClick={()=>{void run('react',{emoji:value}).then(()=>dialog.destroy()).catch(()=>{});}}>{value}</button>)}<Input aria-label="Custom reaction" placeholder="Or enter an emoji" onChange={event=>{emoji=event.target.value;}} maxLength={32}/></Space>,onOk:()=>{if(!emoji)throw new Error('Choose a reaction.');return run('react',{emoji});}});return;}
      if(action.id==='forward'){let destination='';modal.confirm({title:'Forward message',content:<Select style={{width:'100%'}} showSearch optionFilterProp="label" aria-label="Forward destination" placeholder="Choose a conversation" options={props.entries.filter(entry=>entry.kind!=='community').map(entry=>({value:entry.id,label:entry.title}))} onChange={value=>{destination=value;}}/>,onOk:()=>{if(!destination)throw new Error('Choose a conversation.');return run('forward',{destinationChatId:destination});}});return;}
      if(action.id==='pin-message'){let durationSeconds=86400;modal.confirm({title:'Pin message',content:<Select aria-label="Pin duration" defaultValue={86400} options={[{value:86400,label:'24 hours'},{value:604800,label:'7 days'},{value:2592000,label:'30 days'}]} onChange={value=>{durationSeconds=value;}}/>,onOk:()=>run('pin-message',{durationSeconds})});return;}
      if(action.danger){modal.confirm({title:action.label,content:'Remove this message from WhatsApp? Retained archive copies follow the archive policy.',okButtonProps:{danger:true},onOk:()=>run(action.id)});return;}
      return run(action.id);
    }}))};
  },[modal,message]);
}
