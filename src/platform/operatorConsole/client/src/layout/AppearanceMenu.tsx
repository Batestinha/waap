import type { ReactElement } from 'react';
import { Button, Popover, Segmented, Typography, useSkin, type Skin, type ThemeChoice } from '@m3/ui';
import { Palette } from 'lucide-react';

/** The operator picks the skin and theme per browser. */
export function AppearanceSettings(): ReactElement {
  const { skin, theme, setAppearance } = useSkin();
  return <div className="appearance-menu">
    <Typography.Text type="secondary">Skin</Typography.Text>
    <Segmented<Skin> aria-label="Skin" block value={skin} onChange={value => setAppearance({ skin: value })}
      options={[{ label: 'Material', value: 'm3' }, { label: 'Breeze', value: 'breeze' }, { label: 'Adwaita', value: 'adwaita' }]} />
    <Typography.Text type="secondary">Theme</Typography.Text>
    <Segmented<ThemeChoice> aria-label="Theme" block value={theme} onChange={value => setAppearance({ theme: value })}
      options={[{ label: 'Light', value: 'light' }, { label: 'Dark', value: 'dark' }, { label: 'System', value: 'system' }]} />
  </div>;
}

/** Header control on wider screens; phones find the same settings in the navigation drawer, keeping the title readable. */
export function AppearanceMenu(): ReactElement {
  return <Popover trigger="click" placement="bottomRight" title="Appearance" content={<AppearanceSettings />}>
    <Button type="text" icon={<Palette size={18} />} aria-label="Appearance">Appearance</Button>
  </Popover>;
}
