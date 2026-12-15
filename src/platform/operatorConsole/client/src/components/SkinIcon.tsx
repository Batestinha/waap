import type { ReactElement } from 'react';
import { useSkin } from '@m3/ui';
import { Activity, Bot, Code2, Database, Eye, Home, Menu, MessageCircle, MonitorSmartphone, Package, QrCode, Repeat2, Server, Settings, Store, Users } from 'lucide-react';
import { SKIN_ICONS, type SkinIconName } from './skinIconShapes';

const ADWAITA_ICONS = {
  activity: Activity, bot: Bot, database: Database, developer: Code2, devices: MonitorSmartphone, extension: Store,
  eye: Eye, home: Home, menu: Menu, messages: MessageCircle, people: Users, plugins: Package, 'qr-code': QrCode,
  runtime: Server, settings: Settings, 'sync-alt': Repeat2,
} satisfies Record<SkinIconName, typeof Activity>;

/** Material Symbols, Breeze symbolic icons, or Lucide line icons for Adwaita. */
export function SkinIcon(props: { name: SkinIconName; size?: number }): ReactElement {
  const { skin } = useSkin();
  if (skin === 'adwaita') {
    const Icon = ADWAITA_ICONS[props.name];
    return <Icon size={props.size ?? 18} aria-hidden="true" focusable="false" className="skin-icon" />;
  }
  const shape = SKIN_ICONS[props.name][skin === 'breeze' ? 'breeze' : 'm3'];
  const size = props.size ?? (skin === 'breeze' ? 16 : 24);
  return <svg width={size} height={size} viewBox={shape.viewBox} fill="currentColor" aria-hidden="true" focusable="false" className="skin-icon">
    <path d={shape.d} {...(shape.transform ? { transform: shape.transform } : {})} />
  </svg>;
}

export function isSkinIconName(name: string | undefined): name is SkinIconName {
  return Boolean(name && name in SKIN_ICONS);
}
