import { useMemo } from 'react';
import { Select } from 'antd';

export function TimezoneInput(props: {
  value: string | null;
  onChange(value: string | null): void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const options = useMemo(() => [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone'), ...(props.value ? [props.value] : [])])]
    .sort().map((timezone) => ({ value: timezone, label: timezone.replaceAll('_', ' ') })), [props.value]);
  return <Select
    aria-label="Shared Settings time zone"
    showSearch
    allowClear
    optionFilterProp="label"
    placeholder="Inherit timezone"
    style={{ minWidth: 280 }}
    value={props.value ?? undefined}
    options={options}
    disabled={props.disabled ?? false}
    loading={props.loading ?? false}
    onChange={(value) => props.onChange(value ?? null)}
  />;
}
