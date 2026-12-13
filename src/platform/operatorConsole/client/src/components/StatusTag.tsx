import type { ReactElement } from 'react';
import { Badge, Tag } from '@m3/ui';

export function StatusTag(props: { value: unknown; positive?: string[]; negative?: string[] }): ReactElement {
  const value = String(props.value ?? 'unknown');
  const normalized = value.toLowerCase();
  const positive = props.positive ?? ['ok', 'ready', 'running', 'enabled', 'connected', 'verified', 'sent', 'true'];
  const negative = props.negative ?? ['failed', 'error', 'stopped', 'disabled', 'missing', 'unsafe', 'false'];
  const color = positive.includes(normalized)
    ? 'green'
    : negative.includes(normalized)
      ? 'red'
      : normalized.includes('warn') || normalized.includes('pending')
        ? 'gold'
        : 'blue';
  return <Tag color={color}>{value}</Tag>;
}

export function LiveBadge(props: { ok: boolean; text: string }): ReactElement {
  return <Badge status={props.ok ? 'success' : 'default'} text={props.text} />;
}
