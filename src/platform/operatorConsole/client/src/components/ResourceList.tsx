import type { ReactElement, ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { Button, DirectorySearch, DirectorySearchButton, Empty, Space, Typography } from '@m3/ui';
import { Eye } from 'lucide-react';
import { ItemDetails } from './ItemDetails';
import { CollectionPreview } from './CollectionPreview';
import { asRecord, displayNameForRecord, formatCell, referenceIdsForRecord, rowKey, searchableText, shortCell, titleCase } from './value';

export function ResourceList(props: {
  rows: unknown[];
  preferredColumns?: string[];
  hiddenColumns?: string[];
  actions?: (row: unknown) => ReactNode;
  onInspect?: (row: unknown) => void;
  searchable?: boolean | 'auto';
  searchPlaceholder?: string;
  searchThreshold?: number;
}): ReactElement {
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchable = props.searchable === true || (props.searchable !== false && props.rows.length >= (props.searchThreshold ?? 8));
  const filteredRows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return props.rows;
    }
    return props.rows.filter((row) => searchableText(row).toLowerCase().includes(normalized));
  }, [props.rows, query]);
  if (!props.rows.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No rows" />;
  }
  const scalarRows = props.rows.every(isScalarRow);
  const fields = buildFields(filteredRows.length ? filteredRows : props.rows, props.preferredColumns, props.hiddenColumns);
  return (
    <Space direction="vertical" size="middle" className="full-width resource-list-frame">
      {searchable && <header className="resource-list-tools">
        {searchOpen ? <DirectorySearch value={query} onChange={setQuery}
          label={props.searchPlaceholder ?? 'Search results'}
          onClose={() => { setSearchOpen(false); setQuery(''); }} />
          : <DirectorySearchButton open={false} onClick={() => setSearchOpen(true)} label="Search results" />}
      </header>}
      {filteredRows.length ? (
        <CollectionPreview key={query.trim().toLowerCase()} rows={filteredRows} label="results" previewSize={6} pageSize={12}>
          {(rows, offset) => scalarRows ? (
            <div className="resource-scalar-list">
              {rows.map((row, index) => (
                <article className="resource-scalar-item" key={scalarRowKey(row, offset + index)}>
                  <Typography.Text className="resource-scalar-value">{formatCell(row)}</Typography.Text>
                  {props.actions || props.onInspect ? (
                    <Space size={4} wrap>
                      {props.onInspect ? (
                        <Button type="text" size="small" icon={<Eye size={16} />} aria-label="Inspect row" onClick={() => props.onInspect?.(row)} />
                      ) : null}
                      {props.actions?.(row)}
                    </Space>
                  ) : null}
                </article>
              ))}
            </div>
          ) : (
            <div className="resource-list">
              {rows.map((row, index) => {
                const title = resourceTitle(row, offset + index);
                const record = asRecord(row);
                const visibleFields = fields.filter(field => record[field] !== undefined && record[field] !== null);
                const key = rowKey(row, offset + index);
                const entry = <div className="resource-list-entry">
                  <div>
                    <Typography.Text strong>{title}</Typography.Text>
                    <Typography.Text type="secondary">{resourceSubtitle(row)}</Typography.Text>
                  </div>
                  {props.actions?.(row)}
                </div>;
                if (!visibleFields.length && !props.onInspect) return <div key={key}>{entry}</div>;
                return <ItemDetails key={key} title={title}
                  actions={props.onInspect ? [{ key: 'inspect', label: 'Inspect', icon: <Eye size={16} />,
                    onClick: () => props.onInspect?.(row) }] : []}
                  details={<dl className="resource-list-fields">
                    {visibleFields.map(field => <div className="resource-list-field" key={field}>
                      <dt>{titleCase(field)}</dt><dd>{formatCell(record[field])}</dd>
                    </div>)}
                  </dl>}>
                  {entry}
                </ItemDetails>;
              })}
            </div>
          )}
        </CollectionPreview>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching rows" />
      )}
    </Space>
  );
}

function isScalarRow(row: unknown): boolean {
  return row === null || typeof row !== 'object';
}

function scalarRowKey(row: unknown, index: number): string {
  return `${shortCell(row)}-${index}`;
}

function buildFields(rows: unknown[], preferredColumns: string[] = [], hiddenColumns: string[] = []): string[] {
  const hidden = new Set(hiddenColumns);
  const keys = new Set<string>();
  for (const row of rows.slice(0, 20)) {
    for (const key of Object.keys(asRecord(row))) {
      if (!hidden.has(key)) {
        keys.add(key);
      }
    }
  }
  return [
    ...preferredColumns.filter((key) => keys.has(key)),
    ...[...keys].filter((key) => !preferredColumns.includes(key)).slice(0, Math.max(6, 10 - preferredColumns.length))
  ];
}

function resourceTitle(row: unknown, index: number): string {
  if (isScalarRow(row)) {
    return shortCell(row);
  }
  return displayNameForRecord(row, `Item ${index + 1}`);
}

function resourceSubtitle(row: unknown): string {
  const record = asRecord(row);
  const title = resourceTitle(row, 0);
  const references = referenceIdsForRecord(row).filter((id) => id !== title);
  const statuses = [
    record.kind,
    record.status,
    record.enrollmentStatus,
    record.managementMode,
    record.createdAt
  ].filter((value) => value !== undefined && value !== null && value !== '').map(String);
  return [...statuses, ...references.slice(0, 3)].join(' / ');
}
