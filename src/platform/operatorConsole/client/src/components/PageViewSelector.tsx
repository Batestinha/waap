import { ComboBox, Segmented } from '#ui';
import { createPortal } from 'react-dom';
import { useHeaderSlot } from '../layout/HeaderSlots';
import { viewPlacement } from '../layout/navigationPolicy';

export function PageViewSelector({ label, value, options, onChange, scope = 'page' }: {
  scope?: 'workspace' | 'page';
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (choice: string) => void;
}) {
  const root = useHeaderSlot('switcher');
  const local = useHeaderSlot('views');
  const placement = viewPlacement(scope, options.map(option => option.label), Boolean(root));
  if (placement === 'hidden') return null;
  const slot = placement === 'root' ? root : local;
  const group = placement === 'chooser'
    ? <ComboBox<string> aria-label={label} value={value} options={options} onChange={onChange} />
    : <Segmented<string> className="pref-toggle" aria-label={label} value={value}
      options={options.map(option => ({ ...option, title: option.label }))} onChange={onChange} />;
  return slot ? createPortal(group, slot) : group;
}
