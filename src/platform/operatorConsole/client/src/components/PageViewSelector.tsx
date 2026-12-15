import { Button, DirectoryToolGroup, Dropdown, SkinLabel, WorkspaceFilterChips, useSkin } from '@m3/ui';
import { Check, ChevronDown } from 'lucide-react';
import { PageChrome } from './PageSearch';

export function PageViewSelector({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (choice: string) => void;
}) {
  const { skin } = useSkin();
  if (options.length < 2) return null;
  if (skin === 'breeze') {
    const items = options.map(option => ({ key: option.value, label: option.label,
      icon: option.value === value ? <Check size={14} /> : undefined, onClick: () => onChange(option.value),
    }));
    return <PageChrome commands={{ view: [{ key: label, label, children: items }] }} controls={<DirectoryToolGroup label={label}>
      <Dropdown trigger={['click']} menu={{ items }}>
        <Button icon={<ChevronDown size={16} />} aria-label={label}><SkinLabel>{options.find(option => option.value === value)?.label}</SkinLabel></Button>
      </Dropdown>
    </DirectoryToolGroup>} />;
  }
  return <PageChrome controls={<WorkspaceFilterChips label={label} value={value} options={options} onChange={onChange} />} />;
}
