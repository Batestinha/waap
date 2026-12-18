import { Segmented } from '#ui';
import { PageChrome } from './PageSearch';
import { HeaderSlot, useHeaderSlot } from '../layout/HeaderSlots';

export function PageViewSelector({ label, value, options, onChange, switcher }: {
  switcher?: boolean;
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (choice: string) => void;
}) {
  const slot = useHeaderSlot("switcher");
  if (options.length < 2) return null;

  const group = <Segmented<string> className="pref-toggle" aria-label={label} value={value} options={options} onChange={onChange} />;
  return switcher && slot ? <HeaderSlot name="switcher">{group}</HeaderSlot> : <PageChrome controls={group} />;
}
