export { resolveChatSender } from '../../../../crewInboxContract';

import type { InboxBot, InboxChat } from '../../../../crewInboxContract';

/** The group tree describes the reader only. Other bots have their own membership in the inbox. */
export function subgroupJoiners(communityMembers: InboxBot[], group: Pick<InboxChat, 'bots' | 'former' | 'dismantled' | 'role'> | undefined,
  exclusive: string, registeredReader?: string): InboxBot[] {
  if (group?.former || group?.dismantled || group?.role === 'announcement') return [];
  return communityMembers.filter(bot => (!exclusive || bot.bindingId === exclusive) && bot.bindingId !== registeredReader
    && !group?.bots.some(member => member.bindingId === bot.bindingId && member.present && !member.departure));
}
