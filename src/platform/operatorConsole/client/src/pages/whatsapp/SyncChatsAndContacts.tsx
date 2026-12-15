import { usePageCommands } from '../../layout/PageCommands';
import { useHeaderSlot } from '../../layout/HeaderSlots';
import { useState } from 'react';
import { App, Button } from '@m3/ui';
import { RefreshCw } from 'lucide-react';
import { api, errorMessage, runOperatorAction } from '../../api/client';

/** `runtimeBindingIds`: a crew's bots, each synced (USER 12-11: Chats is crew-wide). */
export function SyncChatsAndContacts(props: { runtimeBindingId: string; runtimeBindingIds?: string[] | undefined; compact?: boolean; pageCommand?: boolean; onSynced: () => void }) {
  const { message } = App.useApp();
  const [syncing, setSyncing] = useState(false);
  const desktopBreeze = Boolean(useHeaderSlot('status'));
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
  usePageCommands(props.pageCommand ? { view: [{
    key: 'sync-chats-and-contacts', label: 'Sync chats and contacts', icon: <RefreshCw size={16} />,
    disabled: syncing, onClick: () => void sync(),
  }] } : {});
  return <Button type={props.compact ? 'text' : 'default'} aria-label="Sync chats and contacts"
    title={props.compact ? 'Sync chats and contacts' : undefined} icon={<RefreshCw size={17} />}
    loading={syncing} onClick={() => void sync()}>{props.compact ? desktopBreeze ? 'Sync' : null : 'Sync chats and contacts'}</Button>;
}
