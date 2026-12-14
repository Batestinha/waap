import type { ReactElement } from 'react';
import { Button, Popover, Segmented, Typography, useSkin, type Skin, type ThemeChoice } from '@m3/ui';
import { Palette } from 'lucide-react';

/** Header control (12-14 skins): the operator picks the skin (Material or Breeze) and the theme, per browser. */
export function AppearanceMenu(props: { isMobile: boolean }): ReactElement {
  const { skin, theme, setAppearance } = useSkin();
  const content = <div className="appearance-menu">
    <Typography.Text type="secondary">Style</Typography.Text>
    <Segmented<Skin> block value={skin} onChange={value => setAppearance({ skin: value })}
      options={[{ label: 'Material', value: 'm3' }, { label: 'Breeze', value: 'breeze' }]} />
    <Typography.Text type="secondary">Theme</Typography.Text>
    <Segmented<ThemeChoice> block value={theme} onChange={value => setAppearance({ theme: value })}
      options={[{ label: 'Light', value: 'light' }, { label: 'Dark', value: 'dark' }, { label: 'System', value: 'system' }]} />
  </div>;
  return <Popover trigger="click" placement="bottomRight" title="Appearance" content={content}>
    <Button type="text" icon={<Palette size={18} />} aria-label="Appearance">{props.isMobile ? null : 'Appearance'}</Button>
  </Popover>;
}
