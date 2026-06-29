import type { ReactElement, ReactNode } from 'react';
import type { ColumnsType } from 'antd/es/table';
import { Button, Empty, Space, Table } from 'antd';
import { Eye } from 'lucide-react';
import { asRecord, formatCell, rowKey, titleCase } from './value';

export function ResourceTable(props: {
  rows: unknown[];
  preferredColumns?: string[];
  hiddenColumns?: string[];
  actions?: (row: unknown) => ReactNode;
  onInspect?: (row: unknown) => void;
  rowSelection?: {
    selectedRowKeys: React.Key[];
    onChange: (selectedRowKeys: React.Key[]) => void;
  };
}): ReactElement {
  if (!props.rows.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No rows" />;
  }

  const columns = buildColumns(props.rows, props.preferredColumns, props.hiddenColumns);
  if (props.actions || props.onInspect) {
    columns.push({
      title: '',
      key: 'actions',
      fixed: 'right',
      width: 96,
      render: (_value, row) => (
        <Space size={4}>
          {props.onInspect ? (
            <Button type="text" size="small" icon={<Eye size={16} />} aria-label="Inspect row" onClick={() => props.onInspect?.(row)} />
          ) : null}
          {props.actions?.(row)}
        </Space>
      )
    });
  }

  return (
    <Table
      size="middle"
      rowKey={(row, index) => rowKey(row, index ?? 0)}
      dataSource={props.rows}
      columns={columns}
      pagination={{ pageSize: 25, showSizeChanger: true }}
      scroll={{ x: 'max-content' }}
      {...(props.rowSelection ? { rowSelection: props.rowSelection } : {})}
    />
  );
}

function buildColumns(rows: unknown[], preferredColumns: string[] = [], hiddenColumns: string[] = []): ColumnsType<unknown> {
  const hidden = new Set(hiddenColumns);
  const keys = new Set<string>();
  for (const row of rows.slice(0, 20)) {
    for (const key of Object.keys(asRecord(row))) {
      if (!hidden.has(key)) {
        keys.add(key);
      }
    }
  }
  const ordered = [
    ...preferredColumns.filter((key) => keys.has(key)),
    ...[...keys].filter((key) => !preferredColumns.includes(key)).slice(0, Math.max(8, 14 - preferredColumns.length))
  ];

  return ordered.map((key) => ({
    title: titleCase(key),
    dataIndex: key,
    key,
    ellipsis: true,
    render: (value) => formatCell(value)
  }));
}
