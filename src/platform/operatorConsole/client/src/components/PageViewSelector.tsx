import { WorkspaceFilterChips } from '@m3/ui';
import { PageChrome } from './PageSearch';

export function PageViewSelector({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: Array<{ label: string; value: string }>;
  onChange: (choice: string) => void;
}) {
  if (options.length < 2) return null;

  return <PageChrome controls={<WorkspaceFilterChips label={label} value={value} options={options} onChange={onChange} />} />;
}
