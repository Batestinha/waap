import type { ReactNode } from 'react';
import SettingsIcon from '@mui/icons-material/Settings';
import DevicesIcon from '@mui/icons-material/Devices';
import PeopleIcon from '@mui/icons-material/People';
import StorefrontIcon from '@mui/icons-material/Storefront';
import { Activity, Bot, Code2, Database, Home, Package, Server, MessageCircle } from 'lucide-react';
import type { OperatorConsoleNavIcon } from '../types';
import { WhatsAppIcon } from './WabpMark';
import { AccountQrIcon, TransportProvidersIcon, WhatsAppQrIcon } from './AccountConnectionIcons';

export function navIcon(icon: OperatorConsoleNavIcon | undefined): ReactNode {
  switch (icon) {
    case 'qr-code': return <AccountQrIcon size={20} />;
    case 'sync-alt': return <TransportProvidersIcon size={20} />;
    case 'whatsapp-qr': return <WhatsAppQrIcon size={22} />;
    case 'devices': return <DevicesIcon sx={{fontSize:20}}/>;
    case 'people': return <PeopleIcon sx={{fontSize:20}}/>;
    case 'extension': return <StorefrontIcon sx={{fontSize:19}}/>;
    case 'activity': return <Activity size={18}/>;
    case 'messages': return <MessageCircle size={18} />;
    // The existing settings navigation token identifies the Platform workspace.
    case 'settings': return <SettingsIcon sx={{fontSize:20}}/>;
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
