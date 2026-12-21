import { useFeedback, ComboBox, TextArea } from "#ui";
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
import { sendMessageAction, type ChatMessageMenu } from './chatMessageActions';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import type { ConversationEntry } from './conversationDirectory';
export interface ReplySelection { messageId:string; sourceChatId:string; targetChatId:string; author:string; text:string }
export interface EditSelection { messageId:string; chatId:string; runtimeBindingId:string; text:string; save(text:string):Promise<unknown> }
interface Menu extends ChatMessageMenu {
  editOwner?: { binding: string; providerId: string; text: string };
  nativeContent?: NativeContent;
  panels?: Array<{ pluginId: string; sectionId: string; contextKey: string; rowId: string }>;
}
interface MenuTarget {
  id: string;
  text: string;
  senderName: string;
  time: string;
  media: [];
  providerId: string;
  menu: Menu['actions'];
}
export function useMessageMenu(props: {
  crewId?: string;
  panelHost?: PanelHost;
  runtimeBindingId: string;
  conversationId?: string;
  entries: ConversationEntry[];
  open(chatId: string, label?: string): void;
  reply(reply: ReplySelection): void;
  edit?: ((edit: EditSelection) => void) | undefined;
  changed(action: string, messageId?: string): void;
  react?: (messageId: string) => void;
  forward?: (items: readonly MenuTarget[]) => void;
  deleteMessages?: (items: readonly MenuTarget[], everyone: boolean, local: boolean) => void;
}) {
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
        crewId: props.crewId, runtimeBindingId: props.runtimeBindingId, chatId, ...(id === undefined ? { latestOwn: 'true' } : { messageId: id }),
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
      react: formLabel('React', 'Reagir'), forward: formLabel('Forward', 'Reencaminhar'),
      'delete-local': formLabel('Delete', 'Eliminar'), 'delete-everyone': formLabel('Delete', 'Eliminar'),
      star: formLabel('Star', 'Marcar com estrela'), unstar: formLabel('Unstar', 'Remover estrela'),
      'pin-message': formLabel('Pin', 'Fixar'), 'unpin-message': formLabel('Unpin', 'Desafixar'),
      'report-to-admins': formLabel('Report to admins', 'Denunciar aos administradores'),
      keep: formLabel('Keep', 'Conservar'), unkeep: formLabel('Stop keeping', 'Deixar de conservar'),
      'fill-form': formLabel('Fill in form', 'Preencher formulário'), 'event.rsvp': formLabel('Respond to event', 'Responder ao evento'),
      'event.edit': formLabel('Edit event', 'Editar evento'), 'event.cancel': formLabel('Cancel event', 'Cancelar evento')
    };
    const requests = new Map<string, string>();
    const run=async(action:string,value:Record<string,unknown>={},reportError=true)=>{
      try {
        if (current.current.runtimeBindingId !== props.runtimeBindingId) {
          throw new Error(formLabel('The selected account changed.', 'A conta selecionada mudou.'));
        }
        const expectedState = data.actions.find(item => item.id === action)?.expectedState;
        const payload = expectedState === undefined ? value : { expectedState, ...value };
        const intent = JSON.stringify([action, payload]);
        const requestId = requests.get(intent) ?? crypto.randomUUID();
        requests.set(intent, requestId);
        const owner = action === 'edit' ? data.editOwner : undefined;
        const result = await sendMessageAction(owner?.binding ?? props.runtimeBindingId, chatId, owner?.providerId ?? data.message.providerMessageId, action,
          payload, requestId, () => current.current.runtimeBindingId === props.runtimeBindingId &&
            current.current.conversationId === props.conversationId);
        if (!Array.isArray(result)) {
          requireCompleted(result.result ?? result);
          if ((result.result ?? result).state === 'unknown') toast.info(formLabel('WhatsApp accepted the change. The new state is unavailable.',
            'O WhatsApp aceitou a alteração. O novo estado está indisponível.'));
        }
        if (action !== 'info') props.changed(action, id ?? data.message.id);
        return result;
      }
      catch(error){if(reportError)toast.error(errorMessage(error));throw error;}
    };
    const target = id && { id, text: data.text, senderName: data.message.senderName, time: '', media: [] as [],
      providerId: data.message.providerMessageId, menu: data.actions };
    const deleteAction = data.actions.find(action => action.id === 'delete-everyone') ?? data.actions.find(action => action.id === 'delete-local');
    const actions = data.actions.filter(action => action.id !== 'vote' && action.id !== 'reactions' &&
      (!action.id.startsWith('delete-') || deleteAction === action));
    return {text:data.text,actions:actions.map(action=>({...action,label:names[action.id]??action.label,run:()=>{
      if (matches.has(action.id)) return matches.get(action.id)!();
      if(action.id==='reply' || action.id==='reply-private'){
        const requestedTarget=action.id==='reply-private'?data.message.sender:chatId;if(!requestedTarget)return;
        const target=props.entries.find(entry=>entry.id===requestedTarget||entry.aliases?.includes(requestedTarget))?.id??requestedTarget;
        props.reply({messageId:data.message.providerMessageId,sourceChatId:chatId,targetChatId:target,author:data.message.senderName,text:data.text});props.open(target,action.id==='reply-private'?data.message.senderName:undefined);return;
      }
      if(action.id==='message-user'){if(data.message.sender)props.open(data.message.sender,data.message.senderName);return;}
      if (action.id === 'react' && id) return props.react?.(id);
      if (action.id === 'forward' && target) return props.forward?.([target]);
      if (action.id.startsWith('delete-') && target && props.deleteMessages) {
        return props.deleteMessages([target], action.id === 'delete-everyone', data.actions.some(item => item.id === 'delete-local'));
      }
      if(action.id==='fill-form' && data.nativeContent?.kind==='form-offer') {
        const form=data.nativeContent.prompt;
        const requestId=crypto.randomUUID();
        let answers:Record<string,string|string[]>={};
        dialogs.confirm({title:form.title,confirm: { label: formLabel('Submit','Enviar'), onPress: async()=>{
            if(current.current.runtimeBindingId!==props.runtimeBindingId) throw new Error(formLabel('The selected account changed.','A conta selecionada mudou.'));
            try {checkedFormAnswers(form,answers);} catch {const msg=formLabel('Choose an answer for each question.','Escolhe uma resposta para cada pergunta.');toast.error(msg);throw new Error(msg);}
            try {
              await api('/api/v1/whatsapp/messages',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId:data.message.chatId,requestId,content:{kind:'native-form-response',parentMessageId:data.message.providerMessageId,answers}}});
              props.changed('fill-form', id);
            } catch(error){toast.error(errorMessage(error));throw error;}
          } },cancelLabel:formLabel('Cancel','Cancelar'),
          content:<FormAnswerFields form={form} onChange={value=>{answers=value;}}/>,});return;
      }
      if(action.id.startsWith('event.')) {
        const dialog=dialogs.show({title:names[action.id],actions:null,
          content:<NativeActionsPanel runtimeBindingId={props.runtimeBindingId} chatId={chatId} event={{action:action.id,messageId:data.message.providerMessageId}} onQueued={()=>{dialog.destroy();props.changed(action.id, id);}}/>});return;
      }
      if(action.id==='native-content' && data.nativeContent) {
        dialogs.show({title:action.label,content:<NativeContentView content={data.nativeContent}/>});return;
      }
      if (action.id === 'pin-message') {
        let durationSeconds = 86400;
        const options = [
          { value: 86400, label: formLabel('24 hours', '24 horas') },
          { value: 604800, label: formLabel('7 days', '7 dias') },
          { value: 2592000, label: formLabel('30 days', '30 dias') }
        ];
        dialogs.confirm({ title: formLabel('Pin message', 'Fixar mensagem'),
          content: <ComboBox aria-label={formLabel('Pin duration', 'Duração da afixação')} defaultValue={durationSeconds}
            options={options} onChange={value => { durationSeconds = value; }} />,
          confirm: { onPress: () => run('pin-message', { durationSeconds }) } });
        return;
      }
      if (action.id === 'edit') {
        if (props.edit && !data.editOwner) {
          props.edit({ messageId: data.message.providerMessageId, chatId, runtimeBindingId: props.runtimeBindingId,
            text: data.text, save: text => run('edit', { text }, false) });
          return;
        }
        let text = data.editOwner?.text ?? data.text;
        dialogs.confirm({ title: 'Edit message', confirm: { label: 'Save', onPress: async () => {
            if (!text.trim()) throw new Error('Enter a message.');
            await run('edit', { text });
          } },
          content: <TextArea aria-label="Message" defaultValue={text} onChange={event => { text = event.target.value; }} />,});
        return;
      }
      if (action.id === 'info') {
        void run(action.id).then(result => {
          const values = Array.isArray(result) ? asArray(result) : Object.entries(asRecord(result)).map(([key, value]) => ({ [key]: value }));
          dialogs.show({ title: action.label, content: values.length ? <ul>{values.map((row, index) =>
            <li key={index}>{formatCell(row)}</li>
          )}</ul> : 'WhatsApp returned no details.' });
        }).catch(() => undefined);
        return;
      }
      if (action.id === 'report-to-admins') {
        dialogs.confirm({ title: names[action.id],
          content: formLabel('WhatsApp flags the selected message for the group admins to review.',
            'O WhatsApp assinala a mensagem selecionada para análise pelos administradores do grupo.'),
          confirm: { destructive: true, onPress: async () => {
            await run(action.id, {}, false);
            void toast.success(formLabel('Message reported to admins.', 'Mensagem denunciada aos administradores.'));
          } }
        });
        return;
      }
      if(action.danger){dialogs.confirm({title:action.label,content:'Remove this message from WhatsApp? Retained archive copies follow the archive policy.',confirm: { destructive:true, onPress: ()=>run(action.id) },});return;}
      return run(action.id).then(() => undefined);
    }}))};
  },[dialogs,toast]);
}
