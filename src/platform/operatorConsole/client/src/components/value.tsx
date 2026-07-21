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
  const id = record.id ?? record.envFile ?? record.pluginId ?? record.scopeId ?? record.chatId ?? record.wid ?? record.lid ??
    record.whatsAppAccountId ?? record.runtimeBindingId ?? record.whatsAppAccountId ?? record.whatsAppSessionId;
  return id ? String(id) : String(index);
}

export function displayNameForRecord(row: unknown, fallback = 'Item'): string {
  const record = asRecord(row);
  const value = [
    record.displayName,
    record.displayLabel,
    record.label,
    record.name,
    record.title,
    record.username,
    record.pushName,
    record.groupName,
    record.communityName,
    record.scopeName,
    record.profileName,
    record.whatsAppAccountDisplayName,
    record.runtimeBindingDisplayName,
    record.whatsAppAccountDisplayName,
    record.whatsAppSessionDisplayName,
    record.pluginName,
    record.pluginId,
    record.scopeId,
    record.id,
    record.chatId,
    record.wid,
    record.lid
  ].find((candidate) => candidate !== undefined && candidate !== null && String(candidate).trim().length > 0);
  return stringValue(value, fallback);
}

export function referenceIdsForRecord(row: unknown): string[] {
  const record = asRecord(row);
  return uniqueStrings([
    record.id,
    record.pluginId,
    record.scopeId,
    record.chatId,
    record.wid,
    record.lid,
    record.targetWid,
    record.principalWid,
    record.whatsAppAccountId,
    record.runtimeBindingId,
    record.whatsAppAccountId,
    record.whatsAppAccountWid,
    record.whatsAppSessionId,
    record.whatsAppSessionWid,
    record.envFile
  ].map((value) => stringValue(value)).filter(Boolean));
}

export function searchableText(value: unknown, depth = 0): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (depth > 2) {
    return '';
  }
  if (Array.isArray(value)) {
    return value.map((entry) => searchableText(entry, depth + 1)).join(' ');
  }
  return Object.entries(asRecord(value))
    .map(([key, entry]) => `${key} ${searchableText(entry, depth + 1)}`)
    .join(' ');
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
    const keys = Object.keys(value as JsonRecord).length;
    return <Typography.Text type="secondary" className="resource-cell-code">{keys ? `${keys} fields` : 'Structured value'}</Typography.Text>;
  }
  const text = String(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function shortCell(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return 'unset';
  }
  if (typeof value === 'object') {
    return 'structured value';
  }
  const text = String(value);
  return text.length > 48 ? `${text.slice(0, 45)}...` : text;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
