import { Button, DirectoryToolGroup, Dropdown, Segmented, SkinLabel, useSkin } from '@m3/ui';
import { ChevronDown } from 'lucide-react';
import { PageChrome } from './PageSearch';

export function PageViewSelector({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (choice: string) => void;
}) {
  const { skin } = useSkin();
  if (options.length < 2) return null;
  if (skin === 'breeze') return <PageChrome controls={<DirectoryToolGroup label={label}>
    <Dropdown trigger={['click']} menu={{ items: options.map(option => ({
      key: option.value, label: option.label, onClick: () => onChange(option.value),
    })) }}>
      <Button icon={<ChevronDown size={16} />} aria-label={label}><SkinLabel>{options.find(option => option.value === value)?.label}</SkinLabel></Button>
    </Dropdown>
  </DirectoryToolGroup>} />;
  return <PageChrome controls={<DirectoryToolGroup label={label}>
    <Segmented aria-label={label} value={value} options={options} onChange={onChange} />
  </DirectoryToolGroup>} />;
}
