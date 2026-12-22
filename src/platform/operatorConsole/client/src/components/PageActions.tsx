import { PageActionToolbar, type ActionMenuItem, type PageActionSpec } from '#ui';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly ActionMenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const workspace = useHeaderSlot('workspaceActions');
  const actions = <>
    <PageActionToolbar primary={primary} secondary={secondary} menu={menu} />
    {extra}
  </>;
  return workspace ? createPortal(actions, workspace) : <div className="m-section-actions">{actions}</div>;
}
