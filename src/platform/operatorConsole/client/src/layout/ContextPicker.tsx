import { cloneElement, useRef, useState, type ComponentProps, type ReactElement } from 'react';
import { Empty, Popover, SearchField, Sheet, SheetClose, SheetContent, SheetTitle } from '#ui';
import { Check, X } from '#ui/icons';
import { Users } from '../components/ActionSymbols';
import { AccountAvatar, CrewAvatar } from '../components/AccountAvatar';
import { useIsPhone } from '../components/modern';
import { crewFaces, crewDisplayName, type ContextCrew, type ContextMember } from '../app/accountSelection';
import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';

const standing = { employer: 'Employer', worker: 'Worker', solo: 'Solo bot' };

type Choice =
  | { mode: 'crew'; onAll?: (() => void) | undefined; choose: (crew: ContextCrew) => void }
  | { mode: 'account'; choose: (member: ContextMember) => void; idle: WhatsAppAccountGroup[]; selectAccount: (account: WhatsAppAccountGroup) => void }
  | { mode: 'remote'; choose: (member: ContextMember) => void };

export function ContextPicker(props: Choice & {
  crews: ContextCrew[];
  selectedBindingId: string;
  trigger: ReactElement<ComponentProps<'button'>>;
}): ReactElement {
  const phone = useIsPhone();
  const invoker = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };
  const title = props.mode === 'crew' ? 'Switch Crew' : props.mode === 'remote' ? 'Switch Remote Bot' : 'Switch Bot';
  const needle = query.trim().toLocaleLowerCase();
  const matches = (...values: string[]) => values.some(value => value.toLocaleLowerCase().includes(needle));
  const rows = props.crews.map(crew => ({ crew, members: matches(crew.name, crew.key) ? crew.members :
    crew.members.filter(m => matches(m.name, m.bindingId, m.account.id)) })).filter(row => row.members.length);
  const chooseCrew = props.mode === 'crew' ? props.choose : undefined;
  const chooseMember = props.mode === 'crew' ? undefined : props.choose;
  const solo = rows.filter(row => row.crew.solo).flatMap(row => row.members);
  const groups = rows.filter(row => !row.crew.solo).map(({crew, members}) =>
    ({ key: 'crew:' + crew.key, label: crew.name, members, faces: crewFaces(crew), total: crew.members.length, solo: false }));
  if (solo.length) groups.push({ key: 'solo', label: 'Solo bots', members: solo, faces: [], solo: true,
    total: props.crews.filter(crew => crew.solo).length });
  const idle = props.mode === 'account' ? props.idle.filter(a => matches(a.displayLabel, a.id)) : [];
  const option = (key: string, name: string, subtitle: string, icon: ReactElement, selected: boolean, select: () => void) =>
    <button type="button" className="context-choice" key={key} aria-pressed={selected} title={name}
      onClick={() => { select(); change(false); }}>
      {icon}
      <span className="switch-copy"><strong>{name}</strong><small>{subtitle}</small></span>
      {selected && <Check size={18} aria-hidden="true" />}
    </button>;
  const avatar = (account: WhatsAppAccountGroup) =>
    <AccountAvatar name={account.displayLabel} src={account.profilePictureUrl} size={28} />;
  const panel = <div className="context-picker-panel" role="group" aria-label={title} onKeyDown={event => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); change(false); invoker.current?.focus(); return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.context-choice'));
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? index + 1 : index <= 0 ? buttons.length - 1 : index - 1;
    buttons[next % buttons.length]?.focus();
  }}>
    <SearchField autoFocus={!phone} allowClear placeholder="Find a crew or bot" aria-label="Find a crew or bot"
      value={query} onChange={event => setQuery(event.target.value)} />
    <div className="context-picker-list">
      {props.mode === 'crew' && props.onAll && matches('All owners') &&
        option('all', 'All owners', 'Crews and solo bots', <Users size={22} />, !props.selectedBindingId, props.onAll)}
      {props.mode === 'crew' ? rows.map(({crew}) => {
        const first = crew.members[0]!;
        const names = crew.members.map(member => member.name);
        const detail = crew.name === crewDisplayName(names)
          ? names.length === 1 ? '1 bot' : names.length + ' bots'
          : names.join(', ');
        return option(crew.key, crew.solo ? first.name : crew.name,
          crew.solo ? 'Solo bot' : detail,
          crew.solo ? avatar(first.account) : <CrewAvatar members={crewFaces(crew)} size={26} />,
          crew.members.some(m => m.bindingId === props.selectedBindingId), () => chooseCrew?.(crew));
      }) : groups.map(group => {
        return <section key={group.key} className="bot-choice-group" aria-label={group.label}>
          <h3>
            {!group.solo && <CrewAvatar members={group.faces} size={18} />}
            <span>{group.label}</span>
            <small>{group.total === 1 ? '1 bot' : group.total + ' bots'}</small>
          </h3>
          {group.members.map(m => option(m.bindingId, m.name, standing[m.standing] + (m.running ? ' · Running' : ' · Stopped'),
            avatar(m.account), m.bindingId === props.selectedBindingId, () => chooseMember?.(m)))}
        </section>;
      })}
      {props.mode === 'account' && idle.length > 0 && <div><h3>Not Running</h3>
        {idle.map(a => option(a.id, a.displayLabel, 'Account', avatar(a), false, () => props.selectAccount(a)))}
      </div>}
      {!rows.length && !idle.length && <Empty compact description={needle ? 'Nothing matches.' : 'No choices available.'} />}
    </div>
  </div>;
  const trigger = cloneElement(props.trigger, { 'aria-expanded': open, 'aria-haspopup': 'dialog',
    onClick: event => { invoker.current = event.currentTarget; if (phone) change(true); } });
  if (phone) return <>{trigger}<Sheet open={open} onOpenChange={change}>
    <SheetContent className="context-sheet" finalFocus={invoker}>
      <div className="context-sheet-heading"><SheetTitle>{title}</SheetTitle>
        <SheetClose aria-label="Close selector"><X size={18} /></SheetClose></div>
      {panel}
    </SheetContent>
  </Sheet></>;
  return <Popover open={open} onOpenChange={change} trigger="click" placement="bottomRight"
    title={title} content={panel} overlayClassName="context-picker-popover">{trigger}</Popover>;
}
