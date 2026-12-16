import type { ReactElement } from 'react';
import { Activity, Bot, Code2, Database, Eye, Home, Menu, MessageCircle, MonitorSmartphone, Package, QrCode, Repeat2, Server, Settings, Store, Users } from 'lucide-react';

const ADWAITA_ICONS = {
  activity: Activity, bot: Bot, database: Database, developer: Code2, devices: MonitorSmartphone, extension: Store,
  eye: Eye, home: Home, menu: Menu, messages: MessageCircle, people: Users, plugins: Package, 'qr-code': QrCode,
  runtime: Server, settings: Settings, 'sync-alt': Repeat2,
};
type SkinIconName = keyof typeof ADWAITA_ICONS;

export function SkinIcon(props: { name: SkinIconName; size?: number }): ReactElement {
  const Icon = ADWAITA_ICONS[props.name];
  return <Icon size={props.size ?? 18} aria-hidden="true" focusable="false" className="skin-icon" />;
}

export function isSkinIconName(name: string | undefined): name is SkinIconName {
  return Boolean(name && Object.hasOwn(ADWAITA_ICONS, name));
}
