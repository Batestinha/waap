import { installedPluginsPath, waapsPath } from '../../../../pluginNavigation';
import { Space, Tag, Typography } from '@m3/ui';
import { Link, useSearchParams } from 'react-router-dom';
import type { ReactElement } from 'react';
import { asArray, asRecord, stringValue } from '../../components/value';

interface Relationship {
  pluginId: string;
  versionRange: string;
  description: string;
  optional: boolean;
  installedVersion: string;
  compatible: boolean;
  removing: boolean;
}

interface RelationshipProps {
  dependencies: unknown;
  integrations: unknown;
  names: Map<string, string>;
}

function relationships(value: unknown): Relationship[] {
  return asArray(value).map(asRecord).flatMap(row => {
    const pluginId = stringValue(row.pluginId);
    if (!pluginId) return [];
    return [{
      pluginId,
      versionRange: stringValue(row.versionRange, '*'),
      description: stringValue(row.description),
      optional: row.optional === true,
      installedVersion: stringValue(row.installedVersion),
      compatible: row.installed === true,
      removing: row.removing === true
    }];
  });
}

function relationshipGroups(props: RelationshipProps) {
  const dependencies = relationships(props.dependencies);
  return [
    { label: 'Requires', required: true, rows: dependencies.filter(row => !row.optional) },
    { label: 'Supports', required: false, rows: [...relationships(props.integrations), ...dependencies.filter(row => row.optional)] }
  ].filter(group => group.rows.length);
}

export function PluginRelationshipSummary(props: RelationshipProps): ReactElement | null {
  const groups = relationshipGroups(props);
  if (!groups.length) return null;
  return (
    <dl className="plugin-relationship-summary">
      {groups.map(group => <div key={group.label}>
        <dt>{group.label}</dt>
        <dd><ul>{group.rows.filter((row, index, rows) => rows.findIndex(other => other.pluginId === row.pluginId) === index).map(row => <li key={row.pluginId}>
          <span>{props.names.get(row.pluginId) ?? row.pluginId}</span>
          {group.required && row.versionRange !== '*' && <Typography.Text code>{row.versionRange}</Typography.Text>}
        </li>)}</ul></dd>
      </div>)}
    </dl>
  );
}

export function PluginRelationshipList(props: RelationshipProps): ReactElement {
  const [search] = useSearchParams();
  const groups = relationshipGroups(props);
  if (!groups.length) return <Typography.Text type="secondary">No plugin requirements or integrations.</Typography.Text>;
  return <div className="plugin-relationship-details">{groups.map(group => <section key={group.label} aria-label={group.label}>
    <Typography.Title level={5}>{group.label}</Typography.Title>
    <ul>{group.rows.map(row => {
      const name = props.names.get(row.pluginId);
      const next = new URLSearchParams(search);
      next.set('plugin', row.pluginId);
      for (const key of ['tab', 'section', 'text', 'view']) next.delete(key);
      let status = group.required ? 'Missing' : 'Not installed';
      if (row.removing) status = 'Being removed';
      else if (row.installedVersion) status = `Installed ${row.installedVersion}${row.compatible ? '' : ' · outside supported range'}`;
      const showWarning = !row.compatible && (group.required || Boolean(row.installedVersion));
      return <li key={row.pluginId}>
        <Space wrap size={[8, 4]}>
          {name ? <Link to={{ pathname: row.installedVersion ? installedPluginsPath : waapsPath, search: next.toString() }}>{name}</Link> : <strong>{row.pluginId}</strong>}
          <Typography.Text code>{row.versionRange === '*' ? 'Any version' : row.versionRange}</Typography.Text>
          <Tag color={showWarning ? 'warning' : 'default'}>{status}</Tag>
        </Space>
        {row.description && <Typography.Text type="secondary">{row.description}</Typography.Text>}
      </li>;
    })}</ul>
  </section>)}</div>;
}
