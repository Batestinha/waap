import { Space, Tag, Typography } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import type { ReactElement } from 'react';
import { asArray, asRecord, stringValue } from '../../components/value';

interface Dependency {
  pluginId: string;
  versionRange: string;
  optional: boolean;
  installedVersion: string;
  satisfied: boolean;
  removing: boolean;
}

function dependencies(value: unknown): Dependency[] {
  return asArray(value).map(asRecord).flatMap(row => {
    const pluginId = stringValue(row.pluginId);
    if (!pluginId) return [];
    return [{
      pluginId, versionRange: stringValue(row.versionRange, '*'), optional: row.optional === true,
      installedVersion: stringValue(row.installedVersion), satisfied: row.installed === true,
      removing: row.removing === true
    }];
  });
}

export function PluginDependencySummary(props: { value: unknown; names: Map<string, string> }): ReactElement | null {
  const rows = dependencies(props.value);
  if (!rows.length) return null;
  return <div className="plugin-dependency-summary">{[false, true].map(optional => {
    const group = rows.filter(row => row.optional === optional);
    return group.length > 0 && <div key={String(optional)}>
      <strong>{optional ? 'Optional' : 'Requires'}</strong>{' '}
      {group.map((row, index) => <span key={row.pluginId}>
        {index > 0 ? ', ' : ''}{props.names.get(row.pluginId) ?? row.pluginId}{' '}
        <code>{row.versionRange === '*' ? 'any version' : row.versionRange}</code>
      </span>)}
    </div>;
  })}</div>;
}

export function PluginDependencyList(props: { value: unknown; names: Map<string, string> }): ReactElement {
  const [search] = useSearchParams();
  const rows = dependencies(props.value);
  if (!rows.length) return <Typography.Text type="secondary">No plugin dependencies.</Typography.Text>;
  return <ul className="plugin-dependency-list" aria-label="Plugin dependencies">{rows.map(row => {
    const name = props.names.get(row.pluginId);
    const next = new URLSearchParams(search);
    next.set('plugin', row.pluginId);
    let status = row.optional ? 'Not installed' : 'Missing';
    if (row.removing) status = 'Being removed';
    else if (row.installedVersion) status = 'Installed ' + row.installedVersion + (row.satisfied ? '' : ' · outside required range');
    return <li key={row.pluginId}>
      <Space wrap size={[8, 4]}>
        {name ? <Link to={{ search: next.toString() }}>{name}</Link> : <strong>{row.pluginId}</strong>}
        <Tag>{row.optional ? 'Optional' : 'Required'}</Tag>
        <Typography.Text code>{row.versionRange}</Typography.Text>
      </Space>
      <Typography.Text type={row.satisfied ? 'secondary' : (!row.optional || row.installedVersion ? 'warning' : 'secondary')}>{status}</Typography.Text>
    </li>;
  })}</ul>;
}
