import { Button, Dropdown, FloatingPageAction, PageActionToolbar, useSkin, type MenuItem, type PageActionSpec } from '@m3/ui';
import { Ellipsis } from 'lucide-react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useDismissHeaderMenu, useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly MenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const toolbar = useHeaderSlot('actions');
  const menuSlot = useHeaderSlot('menuActions');
  const dismissMenu = useDismissHeaderMenu();
  const rail = useHeaderSlot('railAction');
  const { skin } = useSkin();
  if (!toolbar) return <div className="m-section-actions">
    {primary && <Button type="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled} danger={primary.danger}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;
  if (menuSlot) return <>
    {primary && (skin === 'm3' ? <FloatingPageAction action={primary} /> :
      createPortal(<Button type="primary" data-primary-action icon={primary.icon} aria-label={primary.label}
        title={primary.label} onClick={primary.run} disabled={primary.disabled} danger={primary.danger} />, toolbar))}
    {createPortal(<>
      {secondary?.map(action => <Button key={action.id} type="text" icon={action.icon} disabled={action.disabled}
        danger={action.danger} onClick={() => { dismissMenu?.(); action.run(); }}>{action.label}</Button>)}
      {menu?.length ? <Dropdown trigger={['click']} menu={{ items: [...menu], onClick: dismissMenu }}>
        <Button type="text" icon={<Ellipsis size={18} />}>More page actions</Button>
      </Dropdown> : null}
      {extra}
    </>, menuSlot)}
  </>;
  return <>
    {skin === 'm3' && primary && <FloatingPageAction action={primary} />}
    {skin === 'm3' && primary && rail && createPortal(<FloatingPageAction action={primary} rail />, rail)}
    {createPortal(<><PageActionToolbar primary={skin !== 'm3' ? primary : undefined}
      secondary={secondary} menu={menu} />{extra}</>, toolbar)}
  </>;
}
