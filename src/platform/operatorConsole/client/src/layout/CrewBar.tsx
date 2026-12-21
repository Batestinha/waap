import { useMemo, type ReactElement } from 'react';
import { Users } from "../components/ActionSymbols";
import { ChevronDown } from "#ui/icons";
import { AccountAvatar, CrewAvatar } from '../components/AccountAvatar';
import { crewFaces, contextCrews, type ContextCrew, type ContextMember } from '../app/accountSelection';
import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';
import type { RuntimeContextBot } from '../types';
import { ContextPicker } from './ContextPicker';

export function CrewBar(props: {
  mode: 'crew' | 'account';
  allowAll?: boolean;
  onAll?: () => void;
  accounts: WhatsAppAccountGroup[];
  bots: RuntimeContextBot[];
  selectedBindingId: string;
  onSelectCrew: (crew: ContextCrew) => void;
  onSelectMember: (member: ContextMember) => void;
  onSelectAccount: (account: WhatsAppAccountGroup) => void;
}): ReactElement {
  const { crews } = useMemo(() => contextCrews(props.accounts, props.bots), [props.accounts, props.bots]);
  const current = crews.find(crew => crew.members.some(member => member.bindingId === props.selectedBindingId));
  const member = current?.members.find(item => item.bindingId === props.selectedBindingId);
  const account = member?.account ?? props.accounts.find(item => item.runtimes.some(runtime => runtime.runtimeBindingId === props.selectedBindingId));
  const crew = props.mode === 'crew' && current && !current.solo ? current : null;
  const label = props.allowAll && !props.selectedBindingId ? 'All owners' : crew?.name ?? account?.displayLabel;
  const icon = crew ? <CrewAvatar members={crewFaces(crew)} /> : account ?
    <AccountAvatar name={account.displayLabel} src={account.profilePictureUrl} size={24} /> : <Users size={20} aria-hidden="true" />;
  if (!props.allowAll && label && (props.mode === 'crew' ? crews.length : crews.flatMap(c => c.members).length) === 1)
    return <span className="context-static">{icon}{label}</span>;
  const subtitle=crew ? crew.members.length+' bots' : props.mode==='crew' ? 'Solo bot' : 'Bot';
  const action = props.mode === 'crew' ? 'Switch Crew' : 'Switch Bot';
  const trigger = <button type="button" className="operator-context-switcher"
    aria-label={label ? action + ', ' + label : action} title={label ?? action}>
    {icon}
    <span className="switch-copy"><strong>{label ?? action}</strong><small>{subtitle}</small></span>
    <ChevronDown size={14} aria-hidden="true" />
  </button>;
  const common = { crews, selectedBindingId: props.selectedBindingId, trigger };
  return props.mode === 'crew' ? <ContextPicker {...common} mode="crew" onAll={props.allowAll ? props.onAll : undefined} choose={props.onSelectCrew} /> :
    <ContextPicker {...common} mode="account" choose={props.onSelectMember} idle={[]} selectAccount={props.onSelectAccount} />;
}
