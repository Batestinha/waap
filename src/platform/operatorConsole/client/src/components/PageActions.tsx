import { ActionIcon } from './ActionIcon';
import { Button, ActionMenu, PageActionToolbar, type ActionMenuItem, type PageActionSpec } from '#ui';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useDismissHeaderMenu, useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly ActionMenuItem[] | undefined;
  extra?: ReactNode;
}) {
  const header = useHeaderSlot('primary');
  const workspace = useHeaderSlot('workspaceActions');
  const menuSlot = useHeaderSlot('menuActions');
  const dismissMenu = useDismissHeaderMenu();
  if (!header || !workspace) return <div className="m-section-actions">
    {primary && <Button variant="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled} destructive={primary.danger}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;

  // One flat, non-destructive command can lead the header. Keep the rest with their page.
  const main = primary && !primary.danger ? primary : undefined;
  const local = primary?.danger ? [primary, ...(secondary ?? [])] : secondary;
  return <>
    {main && createPortal(<Button variant="text" data-primary-action icon={main.icon} aria-label={main.label}
      title={main.label} onClick={main.run} disabled={main.disabled}>{!menuSlot && main.label}</Button>, header)}
    {!menuSlot && createPortal(<>
      {Boolean(local?.length || menu?.length) && <PageActionToolbar secondary={local} menu={menu} />}
      {extra}
    </>, workspace)}
    {menuSlot && createPortal(<>
      {local?.map(action => <Button key={action.id} variant="text" icon={action.icon}
        disabled={action.disabled} destructive={action.danger} onClick={() => { dismissMenu?.(); action.run(); }}>
        {action.label}
      </Button>)}
      {menu?.length ? <ActionMenu actions={[...menu]} onAction={dismissMenu}>
        <Button variant="text" icon={<ActionIcon name="overflow" />}>More page actions</Button>
      </ActionMenu> : null}
      {extra}
    </>, menuSlot)}
  </>;
}
