import type { InboxBot, InboxChat } from '../../../../crewInboxContract';

export function resolveChatSender(bots: InboxBot[], chat: Pick<InboxChat, 'kind' | 'bots' | 'former' | 'defaultSender'> | null,
  employer: string, requested: string, remembered: string) {
  const senders = !chat || chat.former ? [] : bots.filter(bot => chat.kind === 'personal' ||
    chat.bots.some(row => row.bindingId === bot.bindingId && row.present && !row.departure));
  const preferred = [requested, remembered, chat?.defaultSender, employer];
  const sendAs = preferred.find(id => id && senders.some(bot => bot.bindingId === id)) ?? senders[0]?.bindingId ?? '';
  const fallback = requested || remembered || employer;
  const previous = bots.find(bot => bot.bindingId === fallback);
  const reason = !sendAs || sendAs === fallback ? '' : !previous ? 'Preferred sender unavailable.'
    : !senders.includes(previous) ? `${previous.name} is not in this group.`
    : 'This chat uses a different sender.';
  return { senders, sendAs, reason, reader: sendAs || chat?.bots.find(row => row.departure)?.bindingId || employer };
}
