import type { ReactNode } from 'react';
import { Tag, Typography } from 'antd';

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function stringValue(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) {
    return fallback;
  }
  return String(value);
}

export function numberValue(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function titleCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_./]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function rowKey(row: unknown, index: number): string {
  const record = asRecord(row);
  const id = record.id ?? record.envFile ?? record.pluginId ?? record.scopeId ?? record.chatId ?? record.wid;
  return id ? String(id) : String(index);
}

export function formatCell(value: unknown): ReactNode {
  if (value === undefined || value === null || value === '') {
    return <Typography.Text type="secondary">Unset</Typography.Text>;
  }
  if (typeof value === 'boolean') {
    return <Tag color={value ? 'green' : 'default'}>{value ? 'Yes' : 'No'}</Tag>;
  }
  if (typeof value === 'number') {
    return value.toLocaleString();
  }
  if (Array.isArray(value)) {
    if (!value.length) {
      return <Typography.Text type="secondary">None</Typography.Text>;
    }
    return (
      <span className="tag-list">
        {value.slice(0, 6).map((entry, index) => <Tag key={`${String(entry)}-${index}`}>{shortCell(entry)}</Tag>)}
        {value.length > 6 ? <Tag>+{value.length - 6}</Tag> : null}
      </span>
    );
  }
  if (typeof value === 'object') {
    return <Typography.Text code className="resource-cell-code">{JSON.stringify(value)}</Typography.Text>;
  }
  const text = String(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function shortCell(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return 'unset';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value).slice(0, 48);
  }
  const text = String(value);
  return text.length > 48 ? `${text.slice(0, 45)}...` : text;
}
