import type { ReactNode } from 'react';
import { Tag, Typography } from '@m3/ui';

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
  const candidates = displayNameCandidatesForRecord(record);
  const value = readableDisplayNameFromCandidates(candidates, labelPlaceholdersForRecord(record))
    ?? candidates.find(hasText);
  return stringValue(value, fallback);
}

export function readableDisplayNameForRecord(row: unknown): string | null {
  const record = asRecord(row);
  return readableDisplayNameFromCandidates(displayNameCandidatesForRecord(record), labelPlaceholdersForRecord(record));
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

function displayNameCandidatesForRecord(record: JsonRecord): unknown[] {
  return [
    record.displayName,
    record.displayLabel,
    record.label,
    record.name,
    record.title,
    record.username,
    record.pushName,
    record.pushname,
    record.notify,
    record.fullName,
    record.businessName,
    record.principalDisplayName,
    record.principalName,
    record.contactName,
    record.groupName,
    record.communityName,
    record.scopeName,
    record.profileName,
    record.whatsAppAccountDisplayName,
    record.runtimeBindingDisplayName,
    record.whatsAppSessionDisplayName,
    record.pluginName,
    record.formattedPhoneNumber,
    record.whatsAppAccountFormattedPhoneNumber,
    record.phoneNumber,
    record.whatsAppAccountPhoneNumber,
    record.pluginId,
    record.scopeId,
    record.id,
    record.chatId,
    record.wid,
    record.lid
  ];
}

function labelPlaceholdersForRecord(record: JsonRecord): string[] {
  return uniqueStrings([
    record.formattedPhoneNumber,
    record.phoneNumber,
    record.whatsAppAccountFormattedPhoneNumber,
    record.whatsAppAccountPhoneNumber,
    record.wid,
    record.lid,
    record.targetWid,
    record.principalWid,
    record.whatsAppAccountId,
    record.runtimeBindingId,
    record.whatsAppAccountWid,
    record.whatsAppSessionId,
    record.whatsAppSessionWid,
    record.id,
    record.chatId
  ].map((value) => stringValue(value).trim()).filter(Boolean));
}

function readableDisplayNameFromCandidates(candidates: unknown[], placeholders: string[]): string | null {
  for (const candidate of candidates) {
    const readable = readableDisplayName(candidate, placeholders);
    if (readable) {
      return readable;
    }
  }
  return null;
}

function readableDisplayName(value: unknown, placeholders: string[]): string | null {
  const trimmed = stringValue(value).trim();
  if (!trimmed) {
    return null;
  }
  const normalizedValues = normalizeLabelPlaceholderCandidates(trimmed);
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return null;
  }
  for (const placeholder of placeholders) {
    const placeholderValues = normalizeLabelPlaceholderCandidates(placeholder);
    if (normalizedValues.some((candidate) => placeholderValues.includes(candidate))) {
      return null;
    }
  }
  return trimmed;
}

function normalizeLabelPlaceholderCandidates(value: string): string[] {
  const normalized = value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
  const values = [normalized];
  const [localPart, server] = normalized.split('@', 2);
  if (server && localPart && /^\d{7,15}$/.test(localPart)) {
    values.push(localPart);
  }
  return uniqueStrings(values.filter(Boolean));
}

function hasText(value: unknown): boolean {
  return value !== undefined && value !== null && String(value).trim().length > 0;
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
