import type { ReactElement, ReactNode } from 'react';
import { useState } from 'react';
import { Button, Drawer, Modal, Popover, Select, showKeyboardShortcuts, useMediaQuery, useSkin } from '@m3/ui';
import { EllipsisVertical, Home, Info, Keyboard, KeyRound, LogOut, RefreshCw } from 'lucide-react';
import { SkinIcon } from '../components/SkinIcon';
import { authCopy } from '../api/browser-auth';
import type { OperatorConsoleSession } from '../types';
import { AppearanceSettings } from './AppearanceMenu';

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words.at(-1)![0] : '')).toUpperCase() || '?';
}

export type DesktopDensity = 'comfortable' | 'compact';

/**
 * The session's and the console's own settings in one place (USER 12-14 review: global and session actions leave the
 * header). The compact Material app bar opens it from overflow, and desktop Material uses the account avatar.
 */
export function AccountMenu(props: {
  session?: OperatorConsoleSession | undefined;
  logout: () => void;
  onChangePassword: () => void;
  mobileMenu?: { open: boolean; setOpen: (open: boolean) => void; content: ReactNode } | undefined;
  desktopOptions?: {
    density: DesktopDensity;
    onDensity: (value: DesktopDensity) => void;
    product: { name: string; version: string };
    refresh: () => void;
  } | undefined;
}): ReactElement {
  const { skin } = useSkin();
  const phone = useMediaQuery('(max-width: 599px)');
  const [localOpen, setLocalOpen] = useState(false);
  const open = props.mobileMenu?.open ?? localOpen;
  const setOpen = props.mobileMenu?.setOpen ?? setLocalOpen;
  const [aboutOpen, setAboutOpen] = useState(false);
  const desktop = props.desktopOptions;
  const name = props.session?.displayName || 'Operator';
  const local = props.session?.provider === 'local';
  const oidc = props.session?.provider === 'oidc';
  const content = <div className="account-menu" role="menu" aria-label="Account and appearance">
    <div className="account-menu-identity">
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
      <span className="account-menu-name">{name}</span>
    </div>
    {props.mobileMenu?.content}
    <div className="account-menu-section" aria-label="Appearance"><div className="account-menu-heading">Appearance</div><AppearanceSettings />
      {desktop && <label className="account-menu-density">Density
        <Select aria-label="Density" value={desktop.density} onChange={desktop.onDensity}
          options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} />
      </label>}
    </div>
    <div className="account-menu-items">
      <button type="button" role="menuitem" className="account-menu-item" aria-keyshortcuts="?"
        onClick={() => { setOpen(false); showKeyboardShortcuts(); }}>
        <Keyboard size={18} aria-hidden="true" /><span>Keyboard shortcuts</span><kbd>?</kbd>
      </button>
      {desktop && <>
        <button type="button" role="menuitem" className="account-menu-item" onClick={() => { setOpen(false); desktop.refresh(); }}>
          <RefreshCw size={18} aria-hidden="true" /><span>Refresh page</span>
        </button>
        <button type="button" role="menuitem" className="account-menu-item" onClick={() => { setOpen(false); setAboutOpen(true); }}>
          <Info size={18} aria-hidden="true" /><span>About {desktop.product.name}</span>
        </button>
      </>}
      {local ? <button type="button" role="menuitem" className="account-menu-item" onClick={() => { setOpen(false); props.onChangePassword(); }}>
        <KeyRound size={18} aria-hidden="true" /><span>{skin === 'breeze' ? 'Change Password…' : 'Change password'}</span></button> : null}
      {!local && !oidc ? <a role="menuitem" className="account-menu-item" href="/api/v1/auth/hub"><Home size={18} aria-hidden="true" /><span>{authCopy().hub}</span></a> : null}
      <button type="button" role="menuitem" className="account-menu-item" onClick={props.logout}><LogOut size={18} aria-hidden="true" /><span>{authCopy().logout}</span></button>
    </div>
  </div>;
  const menuName = skin === 'adwaita' ? 'Main Menu' : props.mobileMenu ? 'More options' : 'Application menu';
  const trigger = skin !== 'm3'
    ? <Button type="text" className="account-menu-trigger" icon={<SkinIcon name="menu" />} aria-label={menuName} title={menuName} />
    : <button type="button" className="account-menu-trigger account-menu-avatar-button" aria-label={`Account: ${name}`} title={name}>
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
    </button>;
  if (skin !== 'breeze' && (phone || props.mobileMenu)) return <>
    {skin === 'adwaita' || props.mobileMenu ? <Button type="text" className="account-menu-trigger"
      icon={skin === 'adwaita' ? <SkinIcon name="menu" /> : <EllipsisVertical size={22} />}
      aria-label={menuName} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} /> :
    <button type="button" className="account-menu-trigger account-menu-avatar-button" aria-label={`Account: ${name}`}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span className="account-menu-avatar" aria-hidden="true">{initials(name)}</span>
    </button>}
    <Drawer open={open} onClose={() => setOpen(false)} placement="bottom" height="auto"
      forceRender={Boolean(props.mobileMenu)} destroyOnClose title={props.mobileMenu ? menuName : 'Account and appearance'}>{content}</Drawer>
  </>;
  return <>
    <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={setOpen} content={content} overlayClassName="account-menu-popover">
      {trigger}
    </Popover>
    {aboutOpen && desktop && <Modal open title={`About ${desktop.product.name}`} footer={null} onCancel={() => setAboutOpen(false)}>
      {desktop.product.version && <p>Version {desktop.product.version}</p>}
    </Modal>}
  </>;
}
