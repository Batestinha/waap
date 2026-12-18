import type { ReactNode } from 'react';
import type { OperatorConsoleNavIcon } from '../types';
import { isSymbolicIconName, SymbolicIcon } from './SymbolicIcon';

type NavigationIcon = OperatorConsoleNavIcon | 'attention' | 'diagnostics' | 'statistics';

export function navIcon(icon: NavigationIcon | undefined): ReactNode {
  if (icon === 'whatsapp') return <SymbolicIcon name="whatsapp-web" />;
  if (icon === 'whatsapp-qr') return <SymbolicIcon name="qr-code" />;
  return isSymbolicIconName(icon) ? <SymbolicIcon name={icon} /> : undefined;
}
