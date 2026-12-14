import { useMemo, type ReactElement } from 'react';
import { Button, Tooltip } from '@m3/ui';
import { ChevronDown, Users } from 'lucide-react';
import { AccountAvatar } from '../components/AccountAvatar';
import { contextCrews, type ContextCrew, type ContextMember } from '../app/accountSelection';
import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';
import type { RuntimeContextBot } from '../types';
import { ContextPicker } from './ContextPicker';
import { useIsPhone } from '../components/modern';

/** How many members of the selected crew show by name, and how many other crews show as tiles, before "All crews". */
export const CREW_BAR_MEMBERS = 4;
export const CREW_BAR_OTHER_CREWS = 3;

const STANDING: Record<ContextMember['standing'], string> = { employer: 'Employer', worker: 'Worker', solo: 'Solo bot' };

/**
 * The context bar above a page that works with a crew or a bot (USER 12-11: no dropdown). The selected crew shows its
 * members by name and avatar; other crews are tiles; "All crews" opens the searchable list.
 * - 'crew' pages (Chats) select a whole crew. Clicking a member makes it the page's default sender.
 * - 'account' pages select one member. Another crew's tile lands on its employer.
 */
export function CrewBar(props: {
  mode: 'crew' | 'account';
  accounts: WhatsAppAccountGroup[];
  bots: RuntimeContextBot[];
  selectedBindingId: string;
  /** Crew pages: the member chosen as default sender (the `as` parameter). */
  senderBindingId?: string | null;
  onSelectCrew: (crew: ContextCrew, member?: ContextMember) => void;
  onSelectMember: (member: ContextMember) => void;
  onSelectAccount: (account: WhatsAppAccountGroup) => void;
}): ReactElement {
  const phone = useIsPhone();
  const { crews, notRunning } = useMemo(() => contextCrews(props.accounts, props.bots), [props.accounts, props.bots]);
  const current = crews.find(crew => crew.members.some(member => member.bindingId === props.selectedBindingId));
  const others = crews.filter(crew => crew !== current);
  const shownOthers = others.slice(0, CREW_BAR_OTHER_CREWS);
  const hidden = others.length - shownOthers.length + (props.mode === 'account' ? notRunning.length : 0);
  const highlighted = props.mode === 'crew'
    ? (current?.members.find(member => member.bindingId === props.senderBindingId) ?? current?.members.find(member => member.standing === 'employer'))?.bindingId
    : props.selectedBindingId;
  const members = current?.members ?? [];
  const shownMembers = members.length > CREW_BAR_MEMBERS ? members.slice(0, CREW_BAR_MEMBERS - 1) : members;
  if (highlighted && !shownMembers.some(member => member.bindingId === highlighted)) {
    const extra = members.find(member => member.bindingId === highlighted);
    if (extra) shownMembers.splice(shownMembers.length - 1, 1, extra);
  }
  const moreMembers = members.length - shownMembers.length;

  const pick = (crew: ContextCrew) => {
    if (props.mode === 'crew') props.onSelectCrew(crew);
    else props.onSelectMember(crew.members.find(member => member.standing !== 'worker') ?? crew.members[0]!);
  };
  const memberChip = (crew: ContextCrew, member: ContextMember) => {
    const active = member.bindingId === highlighted;
    const hint = props.mode === 'crew' ? (active ? `${member.name} sends by default` : `Send as ${member.name} by default`) : `Work as ${member.name}`;
    return <Tooltip key={member.bindingId} title={hint}>
      <button type="button" className={`crew-bar-member${active ? ' is-active' : ''}`} aria-pressed={active} aria-label={hint}
        onClick={() => props.mode === 'crew' ? props.onSelectCrew(crew, member) : props.onSelectMember(member)}>
        <span className="crew-bar-avatar">
          <AccountAvatar name={member.name} src={member.account.profilePictureUrl} size={34} />
          <span className={`context-dot${member.running ? ' is-running' : ''}`} aria-label={member.running ? 'Running' : 'Stopped'} />
        </span>
        <span className="crew-bar-member-text">
          <span className="crew-bar-member-name">{member.name}</span>
          <span className="crew-bar-member-role">{STANDING[member.standing]}{active && props.mode === 'crew' ? ' · Crew default' : ''}</span>
        </span>
      </button>
    </Tooltip>;
  };
  const all = <ContextPicker mode={props.mode} accounts={props.accounts} bots={props.bots} selectedBindingId={props.selectedBindingId}
    onSelectCrew={props.onSelectCrew} onSelectMember={props.onSelectMember} onSelectAccount={props.onSelectAccount}
    trigger={<Button className="crew-bar-all" aria-label="All crews and bots">All crews{hidden > 0 ? ` · ${hidden} more` : ''}<ChevronDown size={14} /></Button>} />;

  // USER 12-14 review: on phones the crew bar is one compact control, so the page's own content starts near the top;
  // members, other crews and the sender choice are in the picker it opens.
  if (phone) {
    const sender = members.find(member => member.bindingId === highlighted);
    return <section className={`crew-bar is-${props.mode} is-compact`} aria-label={props.mode === 'crew' ? 'Crew' : 'Bot'}>
      <ContextPicker mode={props.mode} accounts={props.accounts} bots={props.bots} selectedBindingId={props.selectedBindingId}
        onSelectCrew={props.onSelectCrew} onSelectMember={props.onSelectMember} onSelectAccount={props.onSelectAccount}
        trigger={<button type="button" className="crew-bar-compact" aria-label={`${current ? (current.solo ? current.members[0]!.name : current.name) : 'No crew'}: choose crew or bot`}>
          <span className="crew-bar-stack">{(current?.members ?? []).slice(0, 3).map(member =>
            <AccountAvatar key={member.bindingId} name={member.name} src={member.account.profilePictureUrl} size={28} />)}</span>
          <span className="crew-bar-compact-text">
            <span className="crew-bar-crew-name">{current ? (current.solo ? current.members[0]!.name : current.name) : 'No crew or bot selected'}</span>
            {sender && current && !current.solo ? <span className="crew-bar-crew-meta">{props.mode === 'crew' ? `Sends as ${sender.name}` : sender.name}</span> : null}
          </span>
          <ChevronDown size={18} aria-hidden="true" />
        </button>} />
    </section>;
  }
  return <section className={`crew-bar is-${props.mode}`} aria-label={props.mode === 'crew' ? 'Crew' : 'Bot'}>
    {current ? <div className="crew-bar-current">
      <div className="crew-bar-crew">
        <span className="context-crew-glyph"><Users size={16} /></span>
        <span className="crew-bar-crew-text">
          <span className="crew-bar-crew-name">{current.solo ? current.members[0]!.name : current.name}</span>
          <span className="crew-bar-crew-meta">{current.solo ? 'Solo bot' : `Crew · ${current.members.length} bots`}</span>
        </span>
      </div>
      {current.solo && props.mode === 'crew' ? null : <div className="crew-bar-members" role="group" aria-label={`${current.name} members`}>
        {shownMembers.map(member => memberChip(current, member))}
        {moreMembers > 0 ? <ContextPicker mode={props.mode} accounts={props.accounts} bots={props.bots} selectedBindingId={props.selectedBindingId}
          onSelectCrew={props.onSelectCrew} onSelectMember={props.onSelectMember} onSelectAccount={props.onSelectAccount}
          trigger={<button type="button" className="crew-bar-more">+{moreMembers}</button>} /> : null}
      </div>}
    </div> : <div className="crew-bar-current is-empty">No crew or bot selected</div>}
    {shownOthers.length ? <div className="crew-bar-others" role="group" aria-label="Other crews">
      {shownOthers.map(crew => <Tooltip key={crew.key} title={props.mode === 'crew' ? `Switch to ${crew.name}` : `Work as ${crew.members[0]!.name}`}>
        <button type="button" className="crew-bar-other" onClick={() => pick(crew)}>
          <span className="crew-bar-stack">{crew.members.slice(0, 3).map(member =>
            <AccountAvatar key={member.bindingId} name={member.name} src={member.account.profilePictureUrl} size={24} />)}</span>
          <span className="crew-bar-other-name">{crew.solo ? crew.members[0]!.name : crew.name}</span>
        </button>
      </Tooltip>)}
    </div> : null}
    {all}
  </section>;
}
