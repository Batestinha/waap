import { useFeedback } from "#ui";
import { Alert, Button, Popconfirm, Space } from '#ui';
import { errorMessage } from '../../api/client';
import { Section, SettingRow } from '../../components/modern';
import { postBot, useBotLibrary } from './CrewRuleEditor';
import { activeNotices, noticeText } from './BotDirectoryPage';

export function AccountEvidence(props: { accountId?: string; refreshKey: number; onChanged: () => void }) {
  const { message } = useFeedback();
  const { data, reload } = useBotLibrary(props.refreshKey);
  if (!data) return null;
  if (!props.accountId) {
    const retired = data.accounts.filter(a => a.retiredAt);
    if (!retired.length) return null;
    return <Section title="Retired accounts" description="Restoring an account makes it available as a spare. Its previous bot keeps its current number.">
      {retired.map(account => <SettingRow key={account.id} label={account.name}
        help={'Retired ' + new Date(account.retiredAt!).toLocaleString()}>
        <Popconfirm title={'Restore ' + account.name + ' as an unassigned account?'} onConfirm={async () => {
          try {
            await postBot({ action: 'restore', accountId: account.id, confirm: true });
            props.onChanged(); reload();
          } catch (e) { message.error(errorMessage(e)); }
        }}><Button>Restore</Button></Popconfirm>
      </SettingRow>)}
    </Section>;
  }
  const account = data.accounts.find(a => a.id === props.accountId);
  if (!account?.restrictions.length) return null;
  const active = activeNotices(account);
  return <Section title="WhatsApp availability" description={'Linked device · ' + (account.state ?? 'unknown')}>
    {!active.length && account.state !== 'READY' && <Alert type="info" message="Check Linked devices before resuming automation." />}
    {account.restrictions.map(r => <SettingRow key={r.kind}
      label={active.includes(r) ? noticeText(r) : 'Previous notice · ' + r.kind}
      help={[r.source === 'primary' ? 'Primary phone' : r.source === 'WAAP' ? 'Local safety timer' : 'Linked device',
        r.enforcementType, 'Observed ' + new Date(r.observedAt).toLocaleString(),
        r.endsAt ? 'Until ' + new Date(r.endsAt).toLocaleString() : ''].filter(Boolean).join(' · ')}>
      <Space>{active.includes(r) ? 'Active' : r.active ? 'Timer elapsed' : 'Cleared'}</Space>
    </SettingRow>)}
  </Section>;
}
