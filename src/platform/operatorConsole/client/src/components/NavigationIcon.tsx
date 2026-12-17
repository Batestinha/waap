import { MessageSquare } from 'lucide-react';
import type { ReactNode } from 'react';
import type { OperatorConsoleNavIcon } from '../types';
import { WhatsAppIcon } from './WaapMark';
import { WhatsAppQrIcon } from './AccountConnectionIcons';
import { isSkinIconName, SkinIcon } from './SkinIcon';

type NavigationIcon = OperatorConsoleNavIcon | 'attention' | 'diagnostics' | 'statistics';

export function navIcon(icon: NavigationIcon | undefined): ReactNode {
  if (icon === 'messages') return <MessageSquare size={18} aria-hidden="true" focusable="false" className="skin-icon" />;
  if (icon === 'whatsapp') return <WhatsAppIcon size={18} />;
  if (icon === 'whatsapp-qr') return <WhatsAppQrIcon size={22} />;
  return isSkinIconName(icon) ? <SkinIcon name={icon} /> : undefined;
}
