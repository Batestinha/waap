import type { ReactElement } from 'react';
import { StatusLabel } from './modern';

export function StatusTag(props: { value: unknown; positive?: string[]; negative?: string[] }): ReactElement {
  const value = String(props.value ?? 'unknown');
  const normalized = value.toLowerCase();
  const positive = props.positive ?? ['ok', 'ready', 'running', 'enabled', 'connected', 'verified', 'sent', 'true'];
  const negative = props.negative ?? ['failed', 'error', 'stopped', 'disabled', 'missing', 'unsafe', 'false'];
  const tone = positive.includes(normalized) ? 'ok' : negative.includes(normalized) ? 'critical'
    : /warn|pending/.test(normalized) ? 'warning' : 'neutral';
  return <StatusLabel tone={tone}>{/^[A-Z_]+$/.test(value) ? value[0] + normalized.slice(1).replaceAll('_', ' ') : value}</StatusLabel>;
}

export function LiveBadge(props: { ok: boolean; text: string }): ReactElement {
  return <StatusLabel tone={props.ok ? 'ok' : 'neutral'}>{props.text}</StatusLabel>;
}
