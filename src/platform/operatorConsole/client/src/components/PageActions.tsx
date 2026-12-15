import { Button, FloatingPageAction, PageActionToolbar, useSkin, type MenuItem, type PageActionSpec } from '@m3/ui';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly MenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const toolbar = useHeaderSlot('actions');
  const rail = useHeaderSlot('railAction');
  const { skin } = useSkin();
  if (!toolbar) return <div className="m-section-actions">
    {primary && <Button type="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled} danger={primary.danger}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;
  return <>
    {skin === 'm3' && primary && <FloatingPageAction action={primary} />}
    {skin === 'm3' && primary && rail && createPortal(<FloatingPageAction action={primary} rail />, rail)}
    {createPortal(<><PageActionToolbar primary={skin !== 'm3' ? primary : undefined}
      secondary={secondary} menu={menu} />{extra}</>, toolbar)}
  </>;
}
