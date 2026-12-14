import type { ReactNode } from 'react';
import { Activity, Bot, Code2, Database, Home, MonitorSmartphone, Package, Server, MessageCircle, Settings, Store, Users } from 'lucide-react';
import type { OperatorConsoleNavIcon } from '../types';
import { WhatsAppIcon } from './WabpMark';
import { AccountQrIcon, TransportProvidersIcon, WhatsAppQrIcon } from './AccountConnectionIcons';
import { isSkinIconName, SkinIcon } from './SkinIcon';

/** Workspace icons follow the skin's icon set (USER 12-14 review); brand marks (WhatsApp) stay as they are. */
export function navIcon(icon: OperatorConsoleNavIcon | undefined): ReactNode {
  if (icon !== 'whatsapp' && icon !== 'whatsapp-qr' && isSkinIconName(icon)) return <SkinIcon name={icon} />;
  return legacyNavIcon(icon);
}

function legacyNavIcon(icon: OperatorConsoleNavIcon | undefined): ReactNode {
  switch (icon) {
    case 'qr-code': return <AccountQrIcon size={20} />;
    case 'sync-alt': return <TransportProvidersIcon size={20} />;
    case 'whatsapp-qr': return <WhatsAppQrIcon size={22} />;
    case 'devices': return <MonitorSmartphone size={20} />;
    case 'people': return <Users size={20} />;
    case 'extension': return <Store size={19} />;
    case 'activity': return <Activity size={18}/>;
    case 'messages': return <MessageCircle size={18} />;
    // The existing settings navigation token identifies the Platform workspace.
    case 'settings': return <Settings size={20} />;
    case 'home':
      return <Home size={16} />;
    case 'runtime':
      return <Server size={16} />;
    case 'whatsapp':
      return <WhatsAppIcon size={18} />;
    case 'bot':
      return <Bot size={16} />;
    case 'database':
      return <Database size={16} />;
    case 'plugins':
      return <Package size={16} />;
    case 'developer':
      return <Code2 size={16} />;
    default:
      return undefined;
  }
}
