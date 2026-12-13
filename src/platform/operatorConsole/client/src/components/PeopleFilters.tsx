import { Alert, Button, Select, Space } from '@m3/ui';
import { asArray, asRecord, stringValue } from './value';
import type { AsyncState } from './AsyncState';

export function namedProfiles(data: unknown) {
  return asArray(data).map(asRecord).filter(row => stringValue(row.kind) !== 'GLOBAL')
    .map(row => ({ value: stringValue(row.id), label: stringValue(row.name, stringValue(row.id)), kind: stringValue(row.kind) }));
}

export type PeopleFilter = 'savedBy' | 'inboundTo' | 'profileSource' | 'profileId';
export const clearPeopleFilters = { savedBy: '', inboundTo: '', profileSource: '', profileId: '' };
export function PeopleFilters(props: {
  bots: { bindingId: string; name: string }[];
  state: Pick<AsyncState<unknown>, 'loading' | 'error' | 'reload'>;
  profiles: { value: string; label: string }[];
  values: Record<PeopleFilter, string>;
  onChange: (key: PeopleFilter, value: string) => void;
}) {
  const members = props.bots.map(bot => ({ value: bot.bindingId, label: bot.name }));
  const fields: { key: PeopleFilter; label: string; options: typeof members }[] = [
    { key: 'savedBy', label: 'Saved in WhatsApp by', options: members },
    { key: 'inboundTo', label: 'Wrote privately to', options: members },
    { key: 'profileSource', label: 'Profile source', options: [
      { value: 'direct', label: 'Direct private assignment' }, { value: 'inherited', label: 'Inherited from a group or community' }
    ] },
    { key: 'profileId', label: 'Bot Profile', options: props.profiles }
  ];
  return <Space direction="vertical" className="people-filter-fields">
    {fields.map(({ key, label, options }) => <label key={key}>{label}
      <Select<string> className="full-width" aria-label={label} allowClear showSearch placeholder="Any"
        value={props.values[key] || null} loading={key === 'profileId' && props.state.loading}
        notFoundContent={key === 'profileId' && props.state.loading ? 'Loading profiles…' : 'No matches'}
        filterOption={(query, option) => [option?.value, option?.label].join(' ').toLowerCase().includes(query.toLowerCase())}
        options={options} onChange={value => props.onChange(key, value ?? '')} />
    </label>)}
    {props.state.error ? <Alert type="error" message="Unable to load profiles" description={props.state.error}
      action={<Button onClick={props.state.reload}>Retry</Button>} /> : !props.state.loading && !props.profiles.length ? 'No profiles available' : null}
  </Space>;
}
