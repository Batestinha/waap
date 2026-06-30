import type { ReactElement, ReactNode } from 'react';
import { Button, Empty, Space, Typography } from 'antd';
import { Eye } from 'lucide-react';
import { asRecord, formatCell, rowKey, stringValue, titleCase } from './value';

export function ResourceList(props: {
  rows: unknown[];
  preferredColumns?: string[];
  hiddenColumns?: string[];
  actions?: (row: unknown) => ReactNode;
  onInspect?: (row: unknown) => void;
}): ReactElement {
  if (!props.rows.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No rows" />;
  }
  const fields = buildFields(props.rows, props.preferredColumns, props.hiddenColumns);
  return (
    <div className="resource-list">
      {props.rows.map((row, index) => (
        <article className="resource-list-item" key={rowKey(row, index)}>
          <div className="resource-list-heading">
            <div className="resource-list-title">
              <Typography.Text strong>{resourceTitle(row, index)}</Typography.Text>
              <Typography.Text type="secondary">{resourceSubtitle(row)}</Typography.Text>
            </div>
            {props.actions || props.onInspect ? (
              <Space size={4} wrap>
                {props.onInspect ? (
                  <Button type="text" size="small" icon={<Eye size={16} />} aria-label="Inspect row" onClick={() => props.onInspect?.(row)} />
                ) : null}
                {props.actions?.(row)}
              </Space>
            ) : null}
          </div>
          <dl className="resource-list-fields">
            {fields.map((field) => (
              <div className="resource-list-field" key={field}>
                <dt>{titleCase(field)}</dt>
                <dd>{formatCell(asRecord(row)[field])}</dd>
              </div>
            ))}
          </dl>
        </article>
      ))}
    </div>
  );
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
  const record = asRecord(row);
  return stringValue(
    record.displayName ??
    record.name ??
    record.title ??
    record.pluginId ??
    record.scopeId ??
    record.id ??
    record.chatId ??
    record.wid,
    `Item ${index + 1}`
  );
}

function resourceSubtitle(row: unknown): string {
  const record = asRecord(row);
  const parts = [
    record.kind,
    record.status,
    record.enrollmentStatus,
    record.managementMode,
    record.createdAt
  ].filter((value) => value !== undefined && value !== null && value !== '');
  return parts.map(String).join(' / ');
}
