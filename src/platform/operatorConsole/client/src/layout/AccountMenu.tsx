import { ActionIcon } from '../components/ActionIcon';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Avatar, Button, Drawer, Popover, showKeyboardShortcuts } from '@m3/ui';
import { Home, Keyboard, KeyRound, LogOut } from 'lucide-react';
import { authCopy, observedFetch } from '../api/browser-auth';
import type { OperatorConsoleSession } from '../types';
import { AppearanceSettings } from './AppearanceMenu';

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words.at(-1)![0] : '')).toUpperCase() || '?';
}

export function AccountMenu(props: {
  session?: OperatorConsoleSession | undefined;
  logout: () => void;
  onChangePassword: () => void;
  mobileMenu?: { open: boolean; setOpen: (open: boolean) => void; content: ReactNode } | undefined;
}): ReactElement {
  const [localOpen, setLocalOpen] = useState(false);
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
  const content = <div className="account-menu" role="menu" aria-label="Account and appearance">
    <div className="account-menu-identity">
      {avatar}
      <span className="account-menu-name">{name}</span>
    </div>
    {props.mobileMenu?.content}
    <div className="account-menu-section" aria-label="Appearance"><div className="account-menu-heading">Appearance</div><AppearanceSettings />
    </div>
    <div className="account-menu-items">
      <button type="button" role="menuitem" className="account-menu-item" aria-keyshortcuts="?"
        onClick={() => { setOpen(false); showKeyboardShortcuts(); }}>
        <Keyboard size={18} aria-hidden="true" /><span>Keyboard shortcuts</span><kbd>?</kbd>
      </button>
      {local ? <button type="button" role="menuitem" className="account-menu-item" onClick={() => { setOpen(false); props.onChangePassword(); }}>
        <KeyRound size={18} aria-hidden="true" /><span>Change password</span></button> : null}
      {!local && !oidc ? <a role="menuitem" className="account-menu-item" href="/api/v1/auth/hub"><Home size={18} aria-hidden="true" /><span>{authCopy().hub}</span></a> : null}
      <button type="button" role="menuitem" className="account-menu-item" onClick={props.logout}><LogOut size={18} aria-hidden="true" /><span>{authCopy().logout}</span></button>
    </div>
  </div>;
  const menuName = 'Main Menu';
  if (props.mobileMenu) return <>
    <Button type="text" className="account-menu-trigger" icon={<ActionIcon name="overflow" />} title={menuName}
      aria-label={menuName} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} />
    <Drawer open={open} onClose={() => setOpen(false)} placement="bottom" height="auto"
      forceRender destroyOnClose title={menuName}>{content}</Drawer>
  </>;
  return <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={setOpen} content={content} overlayClassName="account-menu-popover">
    <Button type="text" className="account-menu-trigger account-menu-desktop" aria-label={`${menuName} · ${name}`}>
      {avatar}
      <span className="account-menu-name" title={name}>{name}</span>
    </Button>
  </Popover>;
}
