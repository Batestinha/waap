import { useState, type ReactNode } from 'react';
import { DirectoryItem, Modal, type MenuItem } from '@m3/ui';
import { Info } from 'lucide-react';

export function ItemDetails({ title, children, details, label = 'Details', actions = [] }: {
  title: string; children: ReactNode; details: ReactNode; label?: string; actions?: MenuItem[];
}) {
  const [open, setOpen] = useState(false);
  return <>
    <DirectoryItem label={`Actions for ${title}`} actions={[
      { key: 'details', label, icon: <Info size={16} />, onClick: () => setOpen(true) }, ...actions,
    ]}>{children}</DirectoryItem>
    {open && <Modal title={title} open footer={null} onCancel={() => setOpen(false)}>{details}</Modal>}
  </>;
}
