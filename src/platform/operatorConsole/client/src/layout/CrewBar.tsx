import { useMemo, type ReactElement } from 'react';
import { Users } from "../components/ActionSymbols";
import { ChevronDown } from "#ui/icons";
import { AccountAvatar } from '../components/AccountAvatar';
import { contextCrews, type ContextCrew, type ContextMember } from '../app/accountSelection';
import type { WhatsAppAccountGroup } from '../pages/sessions/accountModel';
import type { RuntimeContextBot } from '../types';
import { ContextPicker } from './ContextPicker';

export function CrewBar(props: {
  mode: 'crew' | 'account';
  accounts: WhatsAppAccountGroup[];
  bots: RuntimeContextBot[];
  selectedBindingId: string;
  senderBindingId?: string | null;
  onSelectCrew: (crew: ContextCrew, member?: ContextMember) => void;
  onSelectMember: (member: ContextMember) => void;
  onSelectAccount: (account: WhatsAppAccountGroup) => void;
}): ReactElement {
  const { crews } = useMemo(() => contextCrews(props.accounts, props.bots), [props.accounts, props.bots]);
  const current = crews.find(crew => crew.members.some(member => member.bindingId === props.selectedBindingId));
  const member = current?.members.find(item => item.bindingId === (props.senderBindingId || props.selectedBindingId));
  const account = member?.account ?? props.accounts.find(item => item.runtimes.some(runtime => runtime.runtimeBindingId === props.selectedBindingId));
  const label = props.mode === 'crew' && current && !current.solo ? current.name : account?.displayLabel;
  return <ContextPicker mode={props.mode} accounts={props.accounts} bots={props.bots} selectedBindingId={props.selectedBindingId}
    onSelectCrew={props.onSelectCrew} onSelectMember={props.onSelectMember} onSelectAccount={props.onSelectAccount}
    trigger={<button type="button" className="operator-context-switcher"
      aria-label={label ? `${label}: choose crew or bot` : 'Choose crew or bot'} title={label ?? 'Choose crew or bot'}>
      {account ? <AccountAvatar name={label ?? account.displayLabel} src={account.profilePictureUrl} size={28} /> : <Users size={20} aria-hidden="true" />}
      {label && <span className="operator-context-switcher-label">{label}</span>}
      <ChevronDown className="operator-window-context-arrow" size={13} aria-hidden="true" />
    </button>} />;
}
