import { Select, type SelectProps } from '@m3/ui';

// Callers own the scope of the options, including whether account defaults are allowed.
export function ProfilePicker(props: Omit<SelectProps<string>, 'mode'>) {
  return <Select<string> className="full-width" aria-label="Bot Profile" placeholder="Choose a Bot Profile"
    {...props} showSearch filterOption={(query, option) =>
      [option?.label, option?.value].join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())} />;
}
