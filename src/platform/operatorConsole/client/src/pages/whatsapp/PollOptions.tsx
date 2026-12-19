/** @jsxRuntime automatic */
import { Input, Space } from '#ui';

export const MAX_POLL_OPTIONS = 12;

export function PollOptions({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const rows = value.slice(0, MAX_POLL_OPTIONS);
  if (!rows.length || (rows.length < MAX_POLL_OPTIONS && rows.at(-1)?.trim())) rows.push('');
  return <Space direction="vertical" className="full-width" data-ui="poll-options">
    {rows.map((option, index) => <Input key={index} aria-label={`Poll option ${index + 1}`} placeholder="Poll option"
      value={option} onChange={event => {
        const next = [...rows];
        next[index] = event.target.value;
        while (next.at(-1) === '') next.pop();
        onChange(next);
      }} onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.currentTarget.closest('[data-ui="poll-options"]')?.querySelectorAll('input')[index + 1]?.focus();
      }} />)}
  </Space>;
}
