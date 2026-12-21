import { useRef, useState } from 'react';
import { useFeedback } from '#ui';
import { ShieldAlert, Trash2 } from '../../components/ActionSymbols';
import type { ChatListRowAction } from './conversationDirectory';
import type { InboxChat } from '../../../../crewInboxContract';
import type { RuntimeContextBot } from '../../types';
import { errorMessage } from '../../api/client';
import {
  blockContactLabel, chatActionSuccess, chatRemovalActions, confirmChatRemoval, confirmContactBlock, confirmExitGroup, exitGroupLabel, exitGroupSuccess,
  favouriteAction, isChatMuted, MUTE_OPTIONS, TIMER_OPTIONS, muteOperation, organizeChatActions, postChatAction, postContactAction, postExitGroup,
  requireCompleted, type ChatOperation
} from './conversationActions';
import { cachedConversationCapabilities } from './conversationCapabilities';
import { readableChatTitle } from './conversationDirectory';

export function useChatRowActions(props: {
  canChangeChats: boolean;
  runtimes: readonly RuntimeContextBot[];
  onSnapshotChanged: () => void;
}) {
  const { dialogs, toast } = useFeedback();
  const pending = useRef(new Set<string>());
  const [, changed] = useState(0);

  return (chat: InboxChat, options?: { header?: boolean; caps?: ReturnType<typeof cachedConversationCapabilities> }): ChatListRowAction[] => {
    if (chat.former || chat.dismantled || chat.openable === false || !chat.id.includes('@')) return [];
    const { actionBindingId: runtimeBindingId, id: chatId } = chat;
    const caps = options?.caps ?? (runtimeBindingId ? cachedConversationCapabilities(runtimeBindingId, chatId) : undefined);
    const runtime = props.runtimes.find(bot => bot.runtimeBindingId === runtimeBindingId);
    const key = `${runtimeBindingId}:${chatId}`;
    const disabledReason = !props.canChangeChats ? 'You do not have permission to change WhatsApp chats.'
      : !runtimeBindingId ? 'No crew account can act in this chat.'
      : runtime?.running === false ? 'The default sender’s bot is stopped.'
      : runtime?.whatsAppSessionState && runtime.whatsAppSessionState !== 'READY' ? 'The default sender’s WhatsApp session is disconnected.'
      : pending.current.has(key) ? 'A chat action is in progress.' : undefined;

    function run(work: () => Promise<void>, reportError = true) {
      if (disabledReason || pending.current.has(key)) return Promise.resolve();
      pending.current.add(key);
      changed(value => value + 1);
      return work().catch(error => {
        if (!reportError) throw error;
        void toast.error(errorMessage(error));
      }).finally(() => {
        pending.current.delete(key);
        changed(value => value + 1);
      });
    }

    const members=chat.kind==='group' ? chat.bots.filter(b=>b.present&&!b.departure) : [];
    const shared=(kind:string)=>members.length>1 && ['archive','unarchive','mute','unmute','read','unread','pin','unpin'].includes(kind);
    async function apply(operation: ChatOperation, confirm = false, retry?: string[]) {
      if (!runtimeBindingId) return;
      try {
        const failures:string[]=[];
        const failed: string[] = [];
        for (const target of retry ?? (shared(operation.kind) ? members.map(m => m.bindingId) : [runtimeBindingId])) {
          try {
            const result=await postChatAction<{completed?:boolean;status?:string}>({runtimeBindingId:target,chatId},operation,confirm);
            requireCompleted(result);
            if(!shared(operation.kind)) void toast.success(chatActionSuccess(result));
          } catch(e){
            if(!shared(operation.kind)) throw e;
            failed.push(target);
            failures.push((props.runtimes.find(r=>r.runtimeBindingId===target)?.label??target)+' · '+errorMessage(e));
          }
        }
        if (failed.length) {
          const content = failures.join('\n');
          if (!retry) dialogs.confirm({
            title: 'Some bots could not apply this change',
            content,
            confirm: { label: 'Retry failed bots', onPress: () => run(() => apply(operation, confirm, failed), false) }
          });
          throw Error(content);
        }
        if(shared(operation.kind)) void toast.success(operation.kind === 'read' ? 'Reads scheduled' : 'Applied to all participating bots');
      } finally {
        props.onSnapshotChanged();
      }
    }

    const { archive, pin, reading } = organizeChatActions(chat);
    const chatReason = disabledReason ?? (caps?.chatActions === false ? 'The default sender does not support WhatsApp conversation operations.' : undefined);
    const muteReason = caps?.nativeMethods?.includes('operateNativeChatSettings') ? disabledReason : chatReason;
    const direct = (kind: string, label: string, reason: string | undefined): ChatListRowAction => ({
      key: kind, label: shared(kind)?label+' · All bots':label, disabledReason: reason,
      onClick: () => { if (!reason) void run(() => apply({ kind })); }
    });
    const favourite = favouriteAction(chat.favourite === true);
    const muted = isChatMuted(chat);
    const favouriteReason = disabledReason ?? (caps?.nativeMethods && !caps.nativeMethods.includes('operateNativeChatSettings')
      ? 'Synchronized chat organization is unavailable for this account.'
      : chat.favourite === undefined ? 'Favorite status is unavailable locally.' : undefined);
    const blockReason = disabledReason ?? (caps?.contactActions === false && !caps.nativeMethods?.includes('operateNativeContact')
      ? 'Contact operations are unavailable for this account.' : undefined);
    const leaveReason = disabledReason ?? (caps?.group?.botIsMember === false ? 'The WhatsApp account is no longer in this group.' : undefined);
    const timerAvailable = options?.header && (chat.kind === 'personal' ? caps?.nativeMethods?.includes('operateNativeChatSettings')
      : chat.kind === 'group' && caps?.group?.canChangeInfo && caps.nativeMethods?.includes('setGroupDisappearingMessages'));
    return [
      ...(timerAvailable ? [{
        key: 'disappearing', label: 'Disappearing messages', disabledReason,
        children: TIMER_OPTIONS.map(option => ({ key: 'timer-' + option.value, label: option.label,
          onClick: () => void run(() => apply({ kind: 'disappearing', durationSeconds: option.value })) }))
      }] : []),
      ...reading.map(({ kind, label }) => direct(kind, label, chatReason)),
      direct(pin.kind, pin.label, chatReason),
      muted ? direct('unmute', 'Unmute', muteReason) : {
        key: 'mute', label: 'Mute notifications', disabledReason: muteReason,
        children: MUTE_OPTIONS.map(option => ({ key: option.value, label: option.label, onClick: () => { if (!muteReason) void run(() => apply(muteOperation(option.value))); } }))
      },
      direct(archive.kind, archive.label, chatReason),
      {
        key: 'favourite', label: favourite.label,
        disabledReason: favouriteReason,
        onClick: () => { if (!favouriteReason) void run(() => apply(favourite.operation)); }
      },
      ...(chat.kind === 'personal' && (!options?.header || typeof chat.blocked === 'boolean') ? [{
        key: 'block', label: blockContactLabel(chat.blocked === true), disabledReason: blockReason, danger: chat.blocked !== true, icon: <ShieldAlert size={16} />,
        onClick: () => void run(async () => {
          if (!runtimeBindingId || blockReason) return;
          const target = { runtimeBindingId, chatId };
          const profile = await postContactAction<{ blocked?: boolean; name?: string }>(target, { kind: 'inspect' });
          if (typeof profile.blocked !== 'boolean') throw new Error('Block status is unavailable.');
          if (profile.blocked !== (chat.blocked === true)) {
            props.onSnapshotChanged();
            throw new Error('The contact’s block status changed. Open the chat actions again.');
          }
          confirmContactBlock(dialogs, profile.name || readableChatTitle(chat.title, chatId), profile.blocked, operation => run(async () => {
            try {
              requireCompleted(await postContactAction(target, operation, true));
              void toast.success(chatActionSuccess({}));
            } finally {
              props.onSnapshotChanged();
            }
          }, false));
        })
      }] : []),
      ...(chat.kind === 'group' && runtimeBindingId && chat.bots.some(bot => bot.bindingId === runtimeBindingId && bot.present && !bot.departure) ? [{
        key: 'leave', label: exitGroupLabel, disabledReason: leaveReason, danger: true, icon: <Trash2 size={16} />,
        onClick: () => { if (!leaveReason) confirmExitGroup(dialogs, () => run(async () => {
          try {
            await postExitGroup(chatId, runtimeBindingId);
            void toast.success(exitGroupSuccess);
          } finally {
            props.onSnapshotChanged();
          }
        }, false)); }
      }] : []),
      ...chatRemovalActions.map(action => {
        const reason = action.kind === 'clear' ? chatReason
          : disabledReason ?? (caps?.chatControls && !caps.chatControls.some(control => control.id === 'delete')
            ? 'The default sender cannot delete WhatsApp chats.' : undefined);
        return {
          key: action.kind, label: action.label, disabledReason: reason, danger: true, icon: <Trash2 size={16} />,
          onClick: () => { if (!reason) confirmChatRemoval(dialogs, action, () => run(() => apply({ kind: action.kind }, true), false)); }
        };
      })
    ];
  };
}
