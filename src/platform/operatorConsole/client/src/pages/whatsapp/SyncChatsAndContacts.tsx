import { useFeedback } from "#ui";
import { ActionIcon } from '../../components/ActionIcon';
import { useHeaderSlot } from '../../layout/HeaderSlots';
import { useState } from 'react';
import { Button } from '#ui';
import { api, errorMessage, runOperatorAction } from '../../api/client';

/** `runtimeBindingIds`: a crew's bots, each synced (USER 12-11: Chats is crew-wide). */
export function SyncChatsAndContacts(props: { runtimeBindingId: string; runtimeBindingIds?: string[] | undefined; compact?: boolean; onSynced: () => void }) {
  const menuSlot = useHeaderSlot('menuActions');
  const { message } = useFeedback();
  const [syncing, setSyncing] = useState(false);
  async function sync() {
    setSyncing(true);
    try {
      const bindings = props.runtimeBindingIds?.length ? props.runtimeBindingIds : [props.runtimeBindingId];
      const settled = await Promise.all(bindings.map(runtimeBindingId => Promise.allSettled([
        api('/api/v1/groups/discover', { method: 'POST', bodyJson: { runtimeBindingId } }),
        runOperatorAction('account.refreshKnownAccounts', { runtimeBindingId })
      ])));
      const results = [0, 1].map(index => settled.map(row => row[index]!).find(result => result.status === 'rejected') ?? settled[0]![index]!);
      props.onSynced();
      const labels = ['Chats', 'Contacts'];
      results.forEach((result, index) => {
        if (result.status === 'rejected') void message.error(`${labels[index]} could not sync. ${errorMessage(result.reason)}`);
      });
      if (results.every(result => result.status === 'fulfilled')) void message.success('Chats and contacts synced.');
    } finally {
      setSyncing(false);
    }
  }
  return <Button variant={props.compact ? 'text' : 'default'} aria-label="Sync chats and contacts"
    title={props.compact ? 'Sync chats and contacts' : undefined} icon={<ActionIcon name="refresh" />}
    busy={syncing} onClick={() => void sync()}>{props.compact && !menuSlot ? null : 'Sync chats and contacts'}</Button>;
}
