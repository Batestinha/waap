import { useState, type ReactNode } from 'react';
import { DirectoryItem, DialogPanel, type ActionMenuItem } from '#ui';
import { Info } from './ActionSymbols';

export function ItemDetails({ title, children, details, label = 'Details', actions = [] }: {
  title: string; children: ReactNode; details: ReactNode; label?: string; actions?: ActionMenuItem[];
}) {
  const [open, setOpen] = useState(false);
  return <>
    <DirectoryItem label={`Actions for ${title}`} actions={[
      { key: 'details', label, icon: <Info size={16} />, onClick: () => setOpen(true) }, ...actions,
    ]}>{children}</DirectoryItem>
    {open && <DialogPanel title={title} open onDismiss={() => setOpen(false)}>{details}</DialogPanel>}
  </>;
}
