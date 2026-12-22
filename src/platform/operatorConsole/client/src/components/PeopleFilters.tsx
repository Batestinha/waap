import { identityRenderers } from './AccountAvatar';
import { Alert, Button, ComboBox, Space } from '#ui';
import { asArray, asRecord, stringValue } from './value';
import type { AsyncState } from './AsyncState';

export function namedProfiles(data: unknown) {
  return asArray(data).map(asRecord).filter(row => stringValue(row.kind) !== 'GLOBAL')
    .map(row => ({ value: stringValue(row.id), label: stringValue(row.name, stringValue(row.id)), kind: stringValue(row.kind) }));
}

export type PeopleFilter = 'savedBy' | 'inboundTo' | 'profileSource' | 'profileId';
export const clearPeopleFilters = { savedBy: '', inboundTo: '', profileSource: '', profileId: '' };
export function PeopleFilters(props: {
  bots: { bindingId: string; name: string; avatarDataUrl?: string | null | undefined }[];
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
      <ComboBox<string> className="full-width" aria-label={label} clearable searchable placeholder="Any"
        value={props.values[key] || null} loading={key === 'profileId' && props.state.loading}
        emptyMessage={key === 'profileId' && props.state.loading ? 'Loading profiles…' : 'No matches'}
        filter={(query, option) => [option?.value, option?.label].join(' ').toLowerCase().includes(query.toLowerCase())}
        {...(options === members ? identityRenderers(id => props.bots.filter(b => b.bindingId === id)
          .map(b => ({ name: b.name, src: b.avatarDataUrl }))) : {})}
        options={options} onChange={value => props.onChange(key, value ?? '')} />
    </label>)}
    {props.state.error ? <Alert tone="error" title="Unable to load profiles" detail={props.state.error}
      action={<Button onClick={props.state.reload}>Retry</Button>} /> : !props.state.loading && !props.profiles.length ? 'No profiles available' : null}
  </Space>;
}
