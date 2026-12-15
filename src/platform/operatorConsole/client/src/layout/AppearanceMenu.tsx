import type { ReactElement } from 'react';
import { Button, Popover, Segmented, Select, Typography, useSkin, type Skin, type ThemeChoice, type DesktopDensity } from '@m3/ui';
import { Palette } from 'lucide-react';

/** The operator edits the appearance profile for the current viewport. */
export function AppearanceSettings(): ReactElement {
  const { skin, theme, density, device, editable, error, retry, setAppearance } = useSkin();
  return <div className="appearance-menu">
    <Typography.Text type="secondary">{device === 'desktop' ? 'On desktop' : 'On this phone'}</Typography.Text>
    <Typography.Text type="secondary">Skin</Typography.Text>
    <Segmented<Skin> aria-label="Skin" block disabled={!editable} value={skin} onChange={value => setAppearance({ skin: value })}
      options={[{ label: 'Material', value: 'm3' }, { label: 'Breeze', value: 'breeze' }, { label: 'Adwaita', value: 'adwaita' }]} />
    <Typography.Text type="secondary">Theme</Typography.Text>
    <Segmented<ThemeChoice> aria-label="Theme" block disabled={!editable} value={theme} onChange={value => setAppearance({ theme: value })}
      options={[{ label: 'Light', value: 'light' }, { label: 'Dark', value: 'dark' }, { label: 'System', value: 'system' }]} />
    {device === 'desktop' && <label className="account-menu-density">Density
      <Select<DesktopDensity> aria-label="Density" value={density} disabled={!editable} onChange={density => setAppearance({ density })}
        options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} />
    </label>}
    {error && <span role="status">Couldn’t sync appearance. <Button type="text" onClick={() => void retry?.()}>Retry</Button></span>}
  </div>;
}

/** Header control on wider screens; phones find the same settings in the navigation drawer, keeping the title readable. */
export function AppearanceMenu(): ReactElement {
  return <Popover trigger="click" placement="bottomRight" title="Appearance" content={<AppearanceSettings />}>
    <Button type="text" icon={<Palette size={18} />} aria-label="Appearance">Appearance</Button>
  </Popover>;
}
