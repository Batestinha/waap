import type { ReactElement } from 'react';
import { Activity, Bell, Bot, ChartNoAxesColumn, Code2, Database, MessageCircle, MonitorSmartphone, Package, QrCode, Repeat2, Server, Stethoscope, Store, Users } from "lucide-react";
import { Home, Settings } from "#ui/icons";

const ADWAITA_ICONS = {
  activity: Activity, attention: Bell, bot: Bot, database: Database, developer: Code2,
  devices: MonitorSmartphone, diagnostics: Stethoscope, extension: Store,
  home: Home, messages: MessageCircle, people: Users, plugins: Package, 'qr-code': QrCode,
  runtime: Server, settings: Settings, statistics: ChartNoAxesColumn, 'sync-alt': Repeat2,
};
type SymbolicIconName = keyof typeof ADWAITA_ICONS;

export function SymbolicIcon(props: { name: SymbolicIconName; size?: number }): ReactElement {
  const Icon = ADWAITA_ICONS[props.name];
  return <Icon size={props.size ?? 18} aria-hidden="true" focusable="false" className="symbolic-icon" />;
}

export function isSymbolicIconName(name: string | undefined): name is SymbolicIconName {
  return Boolean(name && Object.hasOwn(ADWAITA_ICONS, name));
}
