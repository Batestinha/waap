import { useState } from 'react';
import { Modal, WorkspaceMenuBar, useSkin, type MenuItem, type PageCommandMenu } from '@m3/ui';
import { Check } from 'lucide-react';
import { AppearanceSettings } from './AppearanceMenu';
import { useWindowCommands } from './PageCommands';

export type DesktopDensity = 'comfortable' | 'compact';

const check = (selected: boolean) => selected ? <Check size={14} aria-hidden /> : undefined;

export function DesktopMenus(props: {
  go: MenuItem[];
  refresh: () => void;
  signOut: () => void;
  notifications?: (() => void) | undefined;
  changePassword?: (() => void) | undefined;
  openHub?: (() => void) | undefined;
  product: { name: string; version: string };
  density: DesktopDensity;
  onDensity: (density: DesktopDensity) => void;
}) {
  const commands = useWindowCommands();
  const { theme, skin, setAppearance } = useSkin();
  const [dialog, setDialog] = useState<'appearance' | 'about' | null>(null);
  const fromPage = (group: PageCommandMenu) => commands?.items(group) ?? [];
  const view = fromPage('view');
  return <>
    <WorkspaceMenuBar label="Application menus" menus={[
      { label: 'File', items: [...fromPage('file'), { key: 'sign-out', label: 'Sign out', onClick: props.signOut }] },
      { label: 'Edit', items: fromPage('edit') },
      { label: 'View', items: [
        ...(view.some(item => item.label === 'Refresh') ? [] : [{ key: 'refresh', label: 'Refresh', onClick: props.refresh }]),
        ...view,
        { key: 'theme', label: 'Theme', children: (['light', 'dark', 'system'] as const).map(value => ({
          key: value, label: value[0]!.toUpperCase() + value.slice(1), icon: check(theme === value), onClick: () => setAppearance({ theme: value }),
        })) },
        { key: 'skin', label: 'Skin', children: (['m3', 'breeze'] as const).map(value => ({
          key: value, label: value === 'm3' ? 'Material' : 'Breeze', icon: check(skin === value), onClick: () => setAppearance({ skin: value }),
        })) },
        { key: 'density', label: 'Density', children: (['comfortable', 'compact'] as const).map(value => ({
          key: value, label: value === 'compact' ? 'Compact' : 'Comfortable', icon: check(props.density === value), onClick: () => props.onDensity(value),
        })) },
      ] },
      { label: 'Go', items: props.go },
      { label: 'Settings', items: [
        ...(props.notifications ? [{ key: 'notifications', label: 'Notifications', onClick: props.notifications }] : []),
        { key: 'appearance', label: 'Appearance…', onClick: () => setDialog('appearance') },
        ...(props.changePassword ? [{ key: 'password', label: 'Change password…', onClick: props.changePassword }] : []),
        ...fromPage('settings'),
      ] },
      { label: 'Help', items: [
        { key: 'about', label: `About ${props.product.name}`, onClick: () => setDialog('about') },
        ...(props.openHub ? [{ key: 'hub', label: 'Go to the Hub', onClick: props.openHub }] : []),
        ...fromPage('help'),
      ] },
    ]} />
    {dialog === 'appearance' && <Modal open title="Appearance" footer={null} onCancel={() => setDialog(null)}><AppearanceSettings /></Modal>}
    {dialog === 'about' && <Modal open title={`About ${props.product.name}`} footer={null} onCancel={() => setDialog(null)}>
      {props.product.version && <p>Version {props.product.version}</p>}
    </Modal>}
  </>;
}
