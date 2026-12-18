import { ActionIcon } from './ActionIcon';
import { Button, ActionMenu, PageActionToolbar, type ActionMenuItem, type PageActionSpec } from '#ui';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '#ui';
import { useContext } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HeaderSlotContext, useDismissHeaderMenu, useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly ActionMenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const toolbar = useHeaderSlot('actions');
  const menuSlot = useHeaderSlot('menuActions');
  const dismissMenu = useDismissHeaderMenu();
  const { openOptions } = useContext(HeaderSlotContext);
  const mainAction = primary && <Button variant="primary" data-primary-action icon={primary.icon} aria-label={primary.label}
    title={primary.label} onClick={primary.run} disabled={primary.disabled} destructive={primary.danger} />;
  if (!toolbar) return <div className="m-section-actions">
    {primary && <Button variant="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled} destructive={primary.danger}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;
  if (menuSlot) return <>
    {createPortal(<>
      {mainAction}
      {!!secondary?.length && <DropdownMenu>
        <DropdownMenuTrigger className="page-overflow" aria-label="More options" title="More options"><ActionIcon name="overflow" /></DropdownMenuTrigger>
        <DropdownMenuContent className="operator-overflow" align="end">
          {secondary.map(action => <DropdownMenuItem key={action.id} disabled={!!action.disabled}
            onClick={action.run}>{action.icon}{action.label}</DropdownMenuItem>)}
          <DropdownMenuItem onClick={openOptions}>{menu?.length || extra ? 'More tools and appearance' : 'Account and appearance'}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
    </>, toolbar)}
    {createPortal(<>
      {menu?.length ? <ActionMenu actions={[...menu]} onAction={dismissMenu}>
        <Button variant="text" icon={<ActionIcon name="overflow" />}>More page actions</Button>
      </ActionMenu> : null}
      {extra}
    </>, menuSlot)}
  </>;
  return createPortal(<>
    <PageActionToolbar primary={primary}
      secondary={secondary} menu={menu} />{extra}
  </>, toolbar);
}
