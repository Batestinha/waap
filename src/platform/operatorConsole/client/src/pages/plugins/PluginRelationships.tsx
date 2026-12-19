import { installedPluginsPath, waapsPath } from '../../../../pluginNavigation';
import { Space, Tag, BodyText, Heading } from '#ui';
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
  completeCatalog: boolean;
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
  // Published manifests can outlive a peer. Keep missing requirements visible and
  // preserve optional peers when a source could not be checked.
  const optional = [...relationships(props.integrations), ...dependencies.filter(row => row.optional)]
    .filter(row => !props.completeCatalog || props.names.has(row.pluginId) || row.installedVersion || row.removing);
  return [
    { label: 'Requires', required: true, rows: dependencies.filter(row => !row.optional) },
    { label: 'Supports', required: false, rows: optional }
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
          {group.required && row.versionRange !== '*' && <BodyText code>{row.versionRange}</BodyText>}
        </li>)}</ul></dd>
      </div>)}
    </dl>
  );
}

export function PluginRelationshipList(props: RelationshipProps): ReactElement {
  const [search] = useSearchParams();
  const groups = relationshipGroups(props);
  if (!groups.length) return <BodyText type="secondary">No plugin requirements or integrations.</BodyText>;
  return <div className="plugin-relationship-details">{groups.map(group => <section key={group.label} aria-label={group.label}>
    <Heading level={5}>{group.label}</Heading>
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
          <BodyText code>{row.versionRange === '*' ? 'Any version' : row.versionRange}</BodyText>
          <Tag color={showWarning ? 'warning' : 'default'}>{status}</Tag>
        </Space>
        {row.description && <BodyText type="secondary">{row.description}</BodyText>}
      </li>;
    })}</ul>
  </section>)}</div>;
}
