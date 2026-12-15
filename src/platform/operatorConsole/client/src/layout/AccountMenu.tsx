import type { ReactElement } from 'react';
import { useState } from 'react';
import { Button, Drawer, Popover, useMediaQuery, useSkin } from '@m3/ui';
import { Home, KeyRound, LogOut } from 'lucide-react';
import { SkinIcon } from '../components/SkinIcon';
import { authCopy } from '../api/browser-auth';
import type { OperatorConsoleSession } from '../types';
import { AppearanceSettings } from './AppearanceMenu';

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words.at(-1)![0] : '')).toUpperCase() || '?';
}

/**
 * The session's and the console's own settings in one place (USER 12-14 review: global and session actions leave the
 * header). Material opens it from an account avatar; Breeze from the application menu button at the tool bar's end.
 */
export function AccountMenu(props: { session?: OperatorConsoleSession | undefined; logout: () => void; onChangePassword: () => void }): ReactElement {
  const { skin } = useSkin();
  const phone = useMediaQuery('(max-width: 599px)');
  const [open, setOpen] = useState(false);
  const name = props.session?.displayName || 'Operator';
  const local = props.session?.provider === 'local';
  const oidc = props.session?.provider === 'oidc';
  const content = <div className="account-menu" role="menu" aria-label="Account and appearance">
    <div className="account-menu-identity">
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
      <span className="account-menu-name">{name}</span>
    </div>
    <div className="account-menu-section" aria-label="Appearance"><div className="account-menu-heading">Appearance</div><AppearanceSettings /></div>
    <div className="account-menu-items">
      {local ? <button type="button" role="menuitem" className="account-menu-item" onClick={() => { setOpen(false); props.onChangePassword(); }}>
        <KeyRound size={18} aria-hidden="true" /><span>{skin === 'breeze' ? 'Change Password…' : 'Change password'}</span></button> : null}
      {!local && !oidc ? <a role="menuitem" className="account-menu-item" href="/api/v1/auth/hub"><Home size={18} aria-hidden="true" /><span>{authCopy().hub}</span></a> : null}
      <button type="button" role="menuitem" className="account-menu-item" onClick={props.logout}><LogOut size={18} aria-hidden="true" /><span>{authCopy().logout}</span></button>
    </div>
  </div>;
  const trigger = skin === 'breeze'
    ? <Button type="text" className="account-menu-trigger" icon={<SkinIcon name="menu" />} aria-label="Application menu" title="Application menu" />
    : <button type="button" className="account-menu-trigger account-menu-avatar-button" aria-label={`Account: ${name}`} title={name}>
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
    </button>;
  if (skin === 'm3' && phone) return <>
    <button type="button" className="account-menu-trigger account-menu-avatar-button" aria-label={`Account: ${name}`}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
    </button>
    <Drawer open={open} onClose={() => setOpen(false)} placement="bottom" height="auto" destroyOnClose
      title="Account and appearance">{content}</Drawer>
  </>;
  return <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={setOpen} content={content} overlayClassName="account-menu-popover">
    {trigger}
  </Popover>;
}
