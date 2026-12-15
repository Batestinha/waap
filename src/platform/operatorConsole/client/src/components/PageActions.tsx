import { Button, Dropdown, FloatingPageAction, PageActionToolbar, useSkin, useMediaQuery, type MenuItem, type PageActionSpec } from '@m3/ui';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from './MaterialPrimitives';
import { useContext } from 'react';
import { Ellipsis, EllipsisVertical } from 'lucide-react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HeaderSlotContext, useDismissHeaderMenu, useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly MenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const toolbar = useHeaderSlot('actions');
  const menuSlot = useHeaderSlot('menuActions');
  const dismissMenu = useDismissHeaderMenu();
  const { skin } = useSkin();
  const { openOptions } = useContext(HeaderSlotContext);
  const floating = useMediaQuery('(max-width: 767px)') && skin === 'm3';
  const mainAction = primary && (floating ? <FloatingPageAction action={primary} /> :
    <Button type="primary" data-primary-action icon={primary.icon} aria-label={primary.label}
      title={primary.label} onClick={primary.run} disabled={primary.disabled} danger={primary.danger}>
      {skin === 'm3' && primary.label}
    </Button>);
  if (!toolbar) return <div className="m-section-actions">
    {primary && <Button type="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled} danger={primary.danger}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;
  if (menuSlot) return <>
    {createPortal(<>
      {mainAction}
      {!!secondary?.length && <DropdownMenu>
        <DropdownMenuTrigger className="page-overflow" aria-label="More options" title="More options"><EllipsisVertical size={20} /></DropdownMenuTrigger>
        <DropdownMenuContent className="operator-overflow" align="end">
          {secondary.map(action => <DropdownMenuItem key={action.id} disabled={!!action.disabled}
            onClick={action.run}>{action.icon}{action.label}</DropdownMenuItem>)}
          <DropdownMenuItem onClick={openOptions}>{menu?.length || extra ? 'More tools and appearance' : 'Account and appearance'}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
    </>, toolbar)}
    {createPortal(<>
      {menu?.length ? <Dropdown trigger={['click']} menu={{ items: [...menu], onClick: dismissMenu }}>
        <Button type="text" icon={<Ellipsis size={18} />}>More page actions</Button>
      </Dropdown> : null}
      {extra}
    </>, menuSlot)}
  </>;
  return createPortal(<>
    {skin === 'm3' && mainAction}
    <PageActionToolbar primary={skin !== 'm3' ? primary : undefined}
      secondary={secondary} menu={menu} />{extra}
  </>, toolbar);
}
