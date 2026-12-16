import type { ReactElement } from 'react';
import { Activity, Bell, Bot, ChartNoAxesColumn, Code2, Database, Home, MessageCircle, MonitorSmartphone, Package, QrCode, Repeat2, Server, Settings, Stethoscope, Store, Users } from 'lucide-react';

const ADWAITA_ICONS = {
  activity: Activity, attention: Bell, bot: Bot, database: Database, developer: Code2,
  devices: MonitorSmartphone, diagnostics: Stethoscope, extension: Store,
  home: Home, messages: MessageCircle, people: Users, plugins: Package, 'qr-code': QrCode,
  runtime: Server, settings: Settings, statistics: ChartNoAxesColumn, 'sync-alt': Repeat2,
};
type SkinIconName = keyof typeof ADWAITA_ICONS;

export function SkinIcon(props: { name: SkinIconName; size?: number }): ReactElement {
  const Icon = ADWAITA_ICONS[props.name];
  return <Icon size={props.size ?? 18} aria-hidden="true" focusable="false" className="skin-icon" />;
}

export function isSkinIconName(name: string | undefined): name is SkinIconName {
  return Boolean(name && Object.hasOwn(ADWAITA_ICONS, name));
}
