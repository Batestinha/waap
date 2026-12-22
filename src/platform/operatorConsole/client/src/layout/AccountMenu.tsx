import type { ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Avatar, DrawerPanel, MainMenu, Popover } from '#ui';
import { KeyRound, LogOut } from "../components/ActionSymbols";
import { Home } from "#ui/icons";
import { authCopy, observedFetch } from '../api/browser-auth';
import type { OperatorConsoleSession } from '../types';

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words.at(-1)![0] : '')).toUpperCase() || '?';
}

export function AccountMenu(props: {
  session?: OperatorConsoleSession | undefined;
  logout: () => void;
  onNavigation?: (() => void) | undefined;
  onChangePassword: () => void;
  mobileMenu?: { open: boolean; setOpen: (open: boolean) => void; content: ReactNode } | undefined;
}): ReactElement {
  const [localOpen, setLocalOpen] = useState(false);
  const [identityOpen, showIdentity] = useState(false);
  const open = props.mobileMenu?.open ?? localOpen;
  const setOpen = props.mobileMenu?.setOpen ?? setLocalOpen;
  const operatorId = props.session?.operatorId;
  const provider = props.session?.provider;
  const [profile, setProfile] = useState<{ operatorId: string; provider: OperatorConsoleSession['provider']; displayName: string; avatarDataUrl?: string }>();
  useEffect(() => {
    if (!operatorId || !provider) return;
    const controller = new AbortController();
    void observedFetch('/api/v1/operator-console/account-profile', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const data = await response.json() as { displayName: string; avatarDataUrl?: string };
        if (!controller.signal.aborted) setProfile({ ...data, operatorId, provider });
      }).catch(() => undefined);
    return () => controller.abort();
  }, [operatorId, provider]);
  const account = profile?.operatorId === operatorId && profile?.provider === provider ? profile : undefined;
  const name = account?.displayName || props.session?.displayName || 'Operator';
  const avatar = <Avatar key={account?.avatarDataUrl ?? name} size={30} alt="" src={account?.avatarDataUrl}>{initials(name)}</Avatar>;
  const local = props.session?.provider === 'local';
  const oidc = props.session?.provider === 'oidc';
  const content = <div className="account-menu">
    <div className="account-menu-identity">
      {avatar}
      <span className="account-menu-name">{name}</span>
    </div>
    <div className="account-menu-items">
      {props.onNavigation && <button type="button" className="account-menu-item" onClick={() => { showIdentity(false); props.onNavigation?.(); }}>
        Navigation Preferences…
      </button>}
      {local ? <button type="button" className="account-menu-item" onClick={() => { showIdentity(false); props.onChangePassword(); }}>
        <KeyRound size={18} aria-hidden="true" /><span>Change password</span></button> : null}
      {!local && !oidc ? <a className="account-menu-item" href="/api/v1/auth/hub"><Home size={18} aria-hidden="true" /><span>{authCopy().hub}</span></a> : null}
      <button type="button" className="account-menu-item" onClick={props.logout}><LogOut size={18} aria-hidden="true" /><span>{authCopy().logout}</span></button>
    </div>
  </div>;
  return <>
    <MainMenu account={content} app="WAAP" description="Manage conversations, accounts and automation."
      {...(props.mobileMenu ? { pageActions: () => setOpen(true) } : {})} />
    <Popover trigger="click" placement="bottomRight" open={identityOpen} onOpenChange={showIdentity} content={content}>
      <button type="button" className="operator-identity" aria-label={'Operator account · ' + name} title={name}>
        {avatar}<span className="operator-display-name">{name}</span>
      </button>
    </Popover>
    {props.mobileMenu && <DrawerPanel open={open} onDismiss={() => setOpen(false)} side="bottom" height="auto" title="Page Actions">
      {props.mobileMenu.content}
    </DrawerPanel>}
  </>;
}
