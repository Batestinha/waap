import { Button, FloatingPageAction, PageActionToolbar, useSkin, type MenuItem, type PageActionSpec, type PageCommandMenu } from '@m3/ui';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePageCommands, type PageCommandGroups } from '../layout/PageCommands';
import { useHeaderSlot } from '../layout/HeaderSlots';

export function PageActions({ primary, secondary, menu, extra, menuGroup = 'edit' }: {
  primary?: PageActionSpec | undefined;
  secondary?: readonly PageActionSpec[] | undefined;
  menu?: readonly MenuItem[] | undefined;
  extra?: ReactNode;
  menuGroup?: PageCommandMenu;
}) {
  const toolbar = useHeaderSlot('actions');
  const rail = useHeaderSlot('railAction');
  const groups: PageCommandGroups = { [menuGroup]: menu ?? [] };
  for (const action of [...(primary ? [primary] : []), ...(secondary ?? [])]) {
    const group = action.menu ?? 'edit';
    groups[group] = [...(groups[group] ?? []), {
      key: action.id, label: action.label, icon: action.icon, disabled: action.disabled, onClick: action.run,
    }];
  }
  usePageCommands(groups);
  const { skin } = useSkin();
  if (!toolbar) return <div className="m-section-actions">
    {primary && <Button type="primary" icon={primary.icon} onClick={primary.run} disabled={primary.disabled}>{primary.label}</Button>}
    <PageActionToolbar secondary={secondary} menu={menu} />
    {extra}
  </div>;
  return <>
    {skin === 'm3' && primary && <FloatingPageAction action={primary} />}
    {skin === 'm3' && primary && rail && createPortal(<FloatingPageAction action={primary} rail />, rail)}
    {createPortal(<><PageActionToolbar primary={skin === 'breeze' ? primary : undefined}
      secondary={secondary} menu={menu} />{extra}</>, toolbar)}
  </>;
}
