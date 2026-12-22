import { Link } from 'react-router-dom';
import { useState } from 'react';
import { Button, ComboBox, ConfirmAction, Input, Space } from '#ui';
import { Section, EntryRow, ComboRow, SettingRow } from '../../components/modern';
import type { Directory } from '../runtime/CrewRuleEditor';

type Unit = Directory['units']['managed'][number];
type Props = {
  data: Directory;
  unit: Unit;
  busy: boolean;
  change: (action: string, values: Record<string, unknown>) => Promise<void>;
};
const options = (values: Record<string,string>) => Object.entries(values).map(([value,label]) => ({ value, label }));
const levels = { INVITED: 'Invited', APPROVED: 'Approved', VERIFIED: 'Verified customer', BLOCKED: 'Blocked' };
const policies = { PRIVATE: 'Selected people and audiences', OPEN: 'Anyone who writes first',
  REGISTER: 'Self-registration', APPROVAL: 'Request approval', VERIFIED: 'Verified customers only', ENQUIRY: 'Public enquiry reply only' };
function local(value: Date | null) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0,16);
}

export function UnitAccessPanel({ unit, data, change, busy }: Props) {
  const { owner } = unit;
  const independent = unit.kind === 'SHARED' || unit.kind === 'SERVICE';
  const [state, setState] = useState<string>(owner.state);
  const [start, setStart] = useState(local(owner.startsAt));
  const [end, setEnd] = useState(local(owner.endsAt));
  const [policy, setPolicy] = useState<string>(owner.admission);
  const [name, setName] = useState(owner.publicName ?? '');
  const [reply, setReply] = useState(owner.enquiryReply ?? '');
  const [person, setPerson] = useState('');
  const [search, setSearch] = useState('');
  const [level, setLevel] = useState('INVITED');
  const [audience, setAudience] = useState('');
  const [channel, setChannel] = useState('');
  const units = data.units.managed.filter(u => u.id !== unit.id && !['PERSONAL','BOT'].includes(u.kind));
  const sources = units.map(u => ({ value: u.id, label: u.name }));
  const channels = units.flatMap(u => u.chats.map(c => ({ value: c.chatId, label: u.name + ' · ' + c.name })));
  const action = (label: string, title: string, key: string, fields: Record<string,unknown>, disabled = false) =>
    <ConfirmAction title={title} confirm={{ onPress: () => change(key, { ...fields, confirm: true }) }}>
      <Button disabled={busy || disabled}>{label}</Button>
    </ConfirmAction>;
  const link = (type: 'channel' | 'audience', target: string, enabled: boolean) => action(enabled ? 'Link' : 'Remove',
    (enabled ? 'Link this ' : 'Remove this ') + type + '?', 'link', { type, target, enabled }, !target);
  const date = (value: string) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
  const query = search.trim().toLowerCase();
  return <Space direction="vertical" className="full-width">
    <Section title="Lifecycle" description="Only active units accept new conversations. Archiving keeps profiles and stored records.">
      <ComboRow label="State"><ComboBox aria-label="State" value={state} onChange={setState}
        options={options({ DRAFT: 'Draft', ACTIVE: 'Active', SUSPENDED: 'Suspended', ARCHIVED: 'Archived' })} /></ComboRow>
      {independent && <>
        <EntryRow label="Start (local time)"><Input aria-label="Start" type="datetime-local" value={start} onChange={e => setStart(e.target.value)} /></EntryRow>
        <EntryRow label="End (local time)"><Input aria-label="End" type="datetime-local" value={end} onChange={e => setEnd(e.target.value)} /></EntryRow>
      </>}
      {action('Apply lifecycle', 'Change when this unit can respond?', 'lifecycle', { state, startsAt: date(start), endsAt: date(end) },
        (!!end && !!start && end <= start) || (state === owner.state && start === local(owner.startsAt) && end === local(owner.endsAt)))}
    </Section>
    {independent && owner.state !== 'ARCHIVED' && <>
      <Section title="Private messages" description="People can use /services and /service NAME. A public contact gives no group or administrator rights.">
        <EntryRow label="Contact name"><Input aria-label="Contact name" maxLength={100} value={name} onChange={e => setName(e.target.value)} /></EntryRow>
        <ComboRow label="Admission"><ComboBox aria-label="Admission" options={options(policies)} value={policy} onChange={setPolicy} /></ComboRow>
        <SettingRow label="Default reply" help="Sent when no plugin answers. In enquiry mode visitors receive only this text.">
          <Input aria-label="Default reply" value={reply} maxLength={2000} onChange={e => setReply(e.target.value)} />
        </SettingRow>
        {action('Apply access', 'Change who can contact this unit?', 'admission',
          { admission: policy, publicName: name.trim() || null, enquiryReply: reply.trim() || null },
          (policy !== 'PRIVATE' && !name.trim()) || (policy === 'ENQUIRY' && !reply.trim()))}
      </Section>
      <Section title="People" description="Use a known identity ID. Verify customers externally before granting verified access. Blocking overrides public and audience access.">
        <EntryRow label="Identity ID"><Input aria-label="Identity ID" value={person} onChange={e => setPerson(e.target.value)} /></EntryRow>
        <ComboRow label="Access"><ComboBox aria-label="Access level" value={level} options={options(levels)} onChange={setLevel} /></ComboRow>
        {action('Set access', 'Change this person’s access?', 'grant', { identityId: person.trim(), access: level }, !person.trim())}
        {!!owner.grants.length && <Input aria-label="Find a person" placeholder="Find a person or request" value={search} onChange={e => setSearch(e.target.value)} />}
        {owner.grants.filter(g => [g.identity.displayName,g.identityId,g.access].join(' ').toLowerCase().includes(query)).map(g =>
          <SettingRow key={g.identityId} label={g.identity.displayName || g.identityId} help={g.access + ' · ' + g.identityId}>
            <Space wrap>
              {g.access === 'REQUESTED' && action('Approve', 'Approve this person?', 'grant', { identityId: g.identityId, access: 'APPROVED' })}
              <Button variant="link" onClick={() => setPerson(g.identityId)}>Edit</Button>
              {action('Remove', 'Remove this entry? General admission rules will apply.', 'grant', { identityId: g.identityId, access: null })}
            </Space>
          </SettingRow>)}
      </Section>
      <Section title="Included audiences" description="Include direct members of another active unit. Their roles, settings and records stay separate.">
        <ComboRow label="Source"><ComboBox searchable searchField="label" aria-label="Source unit" value={audience}
          options={sources.filter(s => !owner.audiences.some(a => a.sourceId === s.value))} onChange={setAudience} /></ComboRow>
        {link('audience', audience, true)}
        {owner.audiences.map(a => <SettingRow key={a.sourceId} label={sources.find(s => s.value === a.sourceId)?.label ?? a.sourceId}>
          {link('audience', a.sourceId, false)}</SettingRow>)}
      </Section>
      <Section title="Additional group channels" description="Use /unit NAME /command in a linked chat. The sender needs access and the bot must serve both units. Replies are visible to the group.">
        <ComboRow label="Chat"><ComboBox searchable searchField="label" aria-label="Additional chat" value={channel}
          options={channels.filter(c => !owner.channels.some(a => a.chatId === c.value))} onChange={setChannel} /></ComboRow>
        {link('channel', channel, true)}
        {owner.channels.map(c => <SettingRow key={c.chatId} label={channels.find(s => s.value === c.chatId)?.label ?? c.chatId}>
          <Link to={'/units?' + new URLSearchParams({ unitId: units.find(u => u.chats.some(chat => chat.chatId === c.chatId))?.id ?? '', chatId: c.chatId })}>Open owning unit</Link>
          {link('channel', c.chatId, false)}</SettingRow>)}
      </Section>
    </>}
  </Space>;
}
