import type { ReactElement } from 'react';
import { Button, Popover, Segmented, ComboBox, useAppearance, type ThemeChoice, type DesktopDensity, BodyText } from '#ui';
import { Palette } from 'lucide-react';

/** The operator edits the appearance profile for the current viewport. */
export function AppearanceSettings(): ReactElement {
  const { theme, density, device, editable, error, retry, setAppearance } = useAppearance();
  return <div className="appearance-menu">
    <BodyText type="secondary">{device === 'desktop' ? 'On desktop' : 'On this phone'}</BodyText>
    <BodyText type="secondary">Theme</BodyText>
    <Segmented<ThemeChoice> aria-label="Theme" block disabled={!editable} value={theme} onChange={value => setAppearance({ theme: value })}
      options={[{ label: 'Light', value: 'light' }, { label: 'Dark', value: 'dark' }, { label: 'System', value: 'system' }]} />
    {device === 'desktop' && <label className="account-menu-density">Density
      <ComboBox<DesktopDensity> aria-label="Density" value={density} disabled={!editable} onChange={density => setAppearance({ density })}
        options={[{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }]} />
    </label>}
    {error && <span role="status">Couldn’t sync appearance. <Button variant="text" onClick={() => void retry?.()}>Retry</Button></span>}
  </div>;
}

/** Header control on wider screens; phones find the same settings in the navigation drawer, keeping the title readable. */
export function AppearanceMenu(): ReactElement {
  return <Popover trigger="click" placement="bottomRight" title="Appearance" content={<AppearanceSettings />}>
    <Button variant="text" icon={<Palette size={18} />} aria-label="Appearance">Appearance</Button>
  </Popover>;
}
