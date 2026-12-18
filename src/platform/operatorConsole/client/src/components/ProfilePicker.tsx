import { ComboBox, type ComboBoxProps } from '#ui';

// Callers own the scope of the options, including whether account defaults are allowed.
export function ProfilePicker(props: Omit<ComboBoxProps<string>, 'multiple' | 'allowCustomValues'>) {
  return <ComboBox<string> className="full-width" aria-label="Bot Profile" placeholder="Choose a Bot Profile"
    {...props} searchable filter={(query, option) =>
      [option?.label, option?.value].join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())} />;
}
