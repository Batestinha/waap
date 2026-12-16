import { cloneElement, useMemo, useRef, useState, type ReactElement } from 'react';
import { Button, Empty, Input, Popover, Tag, Typography } from '@m3/ui';
import { ChevronDown, Users } from 'lucide-react';
import { AccountAvatar } from '../components/AccountAvatar';
import { contextCrews, type ContextCrew, type ContextMember } from '../app/accountSelection';
import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';
import type { RuntimeContextBot } from '../types';

const STANDING: Record<ContextMember['standing'], string> = { employer: 'Employer', worker: 'Worker', solo: 'Solo bot' };

/**
 * The header's context selector (USER 12-11): crews with their members nested under them. A crew page ('crew') selects a
 * whole crew; clicking one of its members also selects the crew and hands that member to the page (Chats: "Send as").
 * An account page ('account') selects one member; the crew rows only group them.
 */
export function ContextPicker(props: {
  mode: 'crew' | 'account';
  accounts: WhatsAppAccountGroup[];
  bots: RuntimeContextBot[];
  selectedBindingId: string;
  onSelectCrew: (crew: ContextCrew, member?: ContextMember) => void;
  onSelectMember: (member: ContextMember) => void;
  onSelectAccount: (account: WhatsAppAccountGroup) => void;
  /** The element that opens the list (the crew bar's "All crews"); the default is a header button. */
  trigger?: ReactElement<{ 'aria-expanded'?: boolean }>;
}): ReactElement {
  const invoker = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const { crews, notRunning } = useMemo(() => contextCrews(props.accounts, props.bots), [props.accounts, props.bots]);
  const current = crews.find(crew => crew.members.some(member => member.bindingId === props.selectedBindingId));
  const currentMember = current?.members.find(member => member.bindingId === props.selectedBindingId);
  const needle = query.trim().toLocaleLowerCase();
  const visible = crews.map(crew => ({ crew, members: !needle || crew.name.toLocaleLowerCase().includes(needle) ? crew.members
    : crew.members.filter(member => member.name.toLocaleLowerCase().includes(needle)) })).filter(row => row.members.length);
  const idle = props.mode === 'account' ? notRunning.filter(account => !needle || account.displayLabel.toLocaleLowerCase().includes(needle)) : [];
  const close = () => { setOpen(false); setQuery(''); };
  const crewLabel = props.mode === 'crew' ? 'Choose crew' : 'Choose bot';

  const memberRow = (crew: ContextCrew, member: ContextMember) => {
    const selected = props.mode === 'account' ? member.bindingId === props.selectedBindingId : false;
    return <button key={member.bindingId} type="button" aria-pressed={selected}
      className={`context-member${selected ? ' selected' : ''}`}
      title={props.mode === 'crew' ? `Select ${crew.name} and prefer ${member.name}` : `Select ${member.name}`}
      onClick={() => { if (props.mode === 'crew') props.onSelectCrew(crew, member); else props.onSelectMember(member); close(); }}>
      <AccountAvatar name={member.name} src={member.account.profilePictureUrl} size={28} />
      <span className="context-member-name">{member.name}</span>
      <Tag className={`context-standing is-${member.standing}`}>{STANDING[member.standing]}</Tag>
      <span className={`context-dot${member.running ? ' is-running' : ''}`} aria-label={member.running ? 'Running' : 'Stopped'} />
    </button>;
  };
  const panel = <div className="context-picker-panel" role="group" aria-label={crewLabel} onKeyDown={event => {
    if (event.key === 'Escape') { close(); invoker.current?.focus(); return; }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.context-picker-list button:enabled'));
    if (!buttons.length) return;
    event.preventDefault();
    const currentIndex = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? currentIndex + 1 : currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1;
    buttons[next % buttons.length]?.focus();
  }}>
    <Input.Search autoFocus allowClear size="small" placeholder="Find a crew or bot" aria-label="Find a crew or bot"
      value={query} onChange={event => setQuery(event.target.value)} />
    <Typography.Text type="secondary" className="context-picker-hint">
      {props.mode === 'crew' ? 'This page works with a whole crew. Members can override crew assignments. Check Send as in each chat.' : 'This page works with one bot.'}
    </Typography.Text>
    <div className="context-picker-list">
      {visible.map(({ crew, members }) => {
        const selectedCrew = props.mode === 'crew' && crew.key === current?.key;
        return <div key={crew.key} className={`context-crew${crew.solo ? ' is-solo' : ''}${selectedCrew ? ' selected' : ''}`}>
          {crew.solo && props.mode === 'account' ? null : <button type="button" aria-pressed={selectedCrew}
            className="context-crew-head" disabled={props.mode === 'account'}
            onClick={() => { props.onSelectCrew(crew); close(); }}>
            <span className="context-crew-glyph"><Users size={16} /></span>
            <span className="context-crew-name">{crew.solo ? crew.members[0]!.name : crew.name}</span>
            <Tag className="context-standing">{crew.solo ? 'Solo bot' : `Crew · ${crew.members.length}`}</Tag>
          </button>}
          {crew.solo && props.mode === 'crew' ? null : <div className="context-crew-members">{members.map(member => memberRow(crew, member))}</div>}
        </div>;
      })}
      {idle.length ? <div className="context-crew is-idle">
        <Typography.Text type="secondary" className="context-crew-caption">Not running</Typography.Text>
        {idle.map(account => <button key={account.id} type="button" aria-pressed={false} className="context-member"
          onClick={() => { props.onSelectAccount(account); close(); }}>
          <AccountAvatar name={account.displayLabel} src={account.profilePictureUrl} size={28} />
          <span className="context-member-name">{account.displayLabel}</span>
        </button>)}
      </div> : null}
      {!visible.length && !idle.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Nothing matches." /> : null}
    </div>
  </div>;
  const label = props.mode === 'crew' ? current?.name : currentMember?.name;
  return <Popover open={open} onOpenChange={value => { if (value) invoker.current = document.activeElement as HTMLElement; setOpen(value); if (!value) setQuery(''); }} trigger="click" placement="bottomRight"
    content={panel} arrow={false} overlayClassName="context-picker-popover">
    {props.trigger ? cloneElement(props.trigger, { 'aria-expanded': open }) : <Button className="operator-context-picker" aria-label={crewLabel} aria-expanded={open}>
      {props.mode === 'account' && currentMember ? <AccountAvatar name={currentMember.name} src={currentMember.account.profilePictureUrl} size={22} />
        : <span className="context-crew-glyph is-small"><Users size={14} /></span>}
      <span className="context-picker-label">{label ?? crewLabel}</span>
      {props.mode === 'account' && current && !current.solo ? <Typography.Text type="secondary" className="context-picker-crew">{current.name}</Typography.Text> : null}
      <ChevronDown size={14} />
    </Button>}
  </Popover>;
}
