import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';

export type TransportRawErrorLogMode = AppConfig['WA_TRANSPORT_RAW_ERROR_LOG'];

export interface TransportRawErrorSnapshot {
  format: 'json';
  bytes: number;
  truncated: boolean;
  value: unknown;
  maxBytes?: number | undefined;
}

interface SerializeOptions {
  mode: Exclude<TransportRawErrorLogMode, 'off'>;
  maxBytes?: number | undefined;
}

interface SerializeState {
  mode: Exclude<TransportRawErrorLogMode, 'off'>;
  seen: WeakMap<object, string>;
  maxDepth: number;
  maxArrayLength: number;
  maxObjectKeys: number;
}

export function recordTransportRawError(input: {
  config: Pick<AppConfig, 'WA_TRANSPORT_RAW_ERROR_LOG' | 'WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES'>;
  operation: string;
  error: unknown;
  context?: Record<string, unknown> | undefined;
  level?: 'debug' | 'warn' | 'error' | undefined;
}): void {
  const mode = input.config.WA_TRANSPORT_RAW_ERROR_LOG ?? 'off';
  if (mode === 'off') {
    return;
  }

  const options = {
    mode,
    maxBytes: input.config.WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES
  };
  const payload = {
    transport: 'whatsapp-web.js',
    operation: input.operation,
    rawError: serializeTransportRawError(input.error, options),
    ...(input.context ? { context: serializeTransportRawError(input.context, options) } : {})
  };

  switch (input.level ?? 'warn') {
    case 'debug':
      logger.debug(payload, 'WhatsApp transport raw error');
      return;
    case 'error':
      logger.error(payload, 'WhatsApp transport raw error');
      return;
    case 'warn':
      logger.warn(payload, 'WhatsApp transport raw error');
      return;
  }
}

export function serializeTransportRawError(value: unknown, options: SerializeOptions): TransportRawErrorSnapshot {
  const maxBytes = normalizeMaxBytes(options.maxBytes);
  const serialized = serializeValue(value, {
    mode: options.mode,
    seen: new WeakMap(),
    maxDepth: 6,
    maxArrayLength: 50,
    maxObjectKeys: 80
  }, '$', undefined, 0);
  const json = JSON.stringify(serialized);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxBytes) {
    return {
      format: 'json',
      bytes,
      truncated: false,
      value: serialized
    };
  }
  return {
    format: 'json',
    bytes,
    truncated: true,
    maxBytes,
    value: truncateUtf8(json, maxBytes)
  };
}

function serializeValue(
  value: unknown,
  state: SerializeState,
  path: string,
  key: string | undefined,
  depth: number
): unknown {
  if (state.mode === 'redacted' && key && shouldRedactProperty(key)) {
    return '[redacted]';
  }
  if (typeof value === 'string') {
    return state.mode === 'redacted' ? redactString(value) : value;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return `${value.toString()}n`;
  }
  if (value === undefined) {
    return '[undefined]';
  }
  if (typeof value === 'symbol') {
    return value.toString();
  }
  if (typeof value === 'function') {
    return `[Function${value.name ? `: ${value.name}` : ''}]`;
  }
  if (typeof value !== 'object') {
    return String(value);
  }

  const existingPath = state.seen.get(value);
  if (existingPath) {
    return `[Circular: ${existingPath}]`;
  }
  if (depth >= state.maxDepth) {
    return `[MaxDepth: ${constructorName(value)}]`;
  }
  state.seen.set(value, path);

  if (value instanceof Error) {
    return serializeError(value, state, path, depth);
  }
  if (Array.isArray(value)) {
    return serializeArray(value, state, path, depth);
  }
  return serializeObject(value as Record<string, unknown>, state, path, depth);
}

function serializeError(error: Error, state: SerializeState, path: string, depth: number): Record<string, unknown> {
  const serialized: Record<string, unknown> = {
    constructorName: constructorName(error),
    name: state.mode === 'redacted' ? redactString(error.name) : error.name,
    message: state.mode === 'redacted' ? redactString(error.message) : error.message
  };
  if (error.stack) {
    serialized.stack = state.mode === 'redacted' ? redactString(error.stack) : error.stack;
  }
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause !== undefined) {
    serialized.cause = serializeValue(cause, state, `${path}.cause`, 'cause', depth + 1);
  }
  for (const propertyName of ownPropertyNames(error)) {
    if (['name', 'message', 'stack', 'cause'].includes(propertyName)) {
      continue;
    }
    serialized[propertyName] = serializeProperty(error as unknown as Record<string, unknown>, propertyName, state, path, depth);
  }
  return serialized;
}

function serializeArray(value: unknown[], state: SerializeState, path: string, depth: number): unknown[] {
  const entries = value
    .slice(0, state.maxArrayLength)
    .map((entry, index) => serializeValue(entry, state, `${path}[${index}]`, String(index), depth + 1));
  if (value.length > state.maxArrayLength) {
    entries.push(`[TruncatedArray: ${value.length - state.maxArrayLength} more]`);
  }
  return entries;
}

function serializeObject(value: Record<string, unknown>, state: SerializeState, path: string, depth: number): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const name = constructorName(value);
  if (name !== 'Object') {
    output.constructorName = name;
  }
  const keys = ownPropertyNames(value);
  for (const propertyName of keys.slice(0, state.maxObjectKeys)) {
    output[propertyName] = serializeProperty(value, propertyName, state, path, depth);
  }
  if (keys.length > state.maxObjectKeys) {
    output.__truncatedKeys = keys.length - state.maxObjectKeys;
  }
  return output;
}

function serializeProperty(
  value: Record<string, unknown>,
  propertyName: string,
  state: SerializeState,
  path: string,
  depth: number
): unknown {
  try {
    return serializeValue(value[propertyName], state, `${path}.${propertyName}`, propertyName, depth + 1);
  } catch (error) {
    return `[ThrownGetter: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

function ownPropertyNames(value: object): string[] {
  return Object.getOwnPropertyNames(value).sort((left, right) => left.localeCompare(right));
}

function constructorName(value: object): string {
  return value.constructor?.name || 'Object';
}

function normalizeMaxBytes(value: number | undefined): number {
  const parsed = Number(value ?? 20000);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 20000;
  }
  return Math.max(1024, Math.floor(parsed));
}

function truncateUtf8(value: string, maxBytes: number): string {
  return Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
}

function shouldRedactProperty(propertyName: string): boolean {
  const normalized = propertyName.replace(/[_-]/g, '').toLowerCase();
  if (/(token|secret|password|apikey|authkey|cookie|clienttoken|refreshtoken|accesstoken|sessiondata)/i.test(normalized)) {
    return true;
  }
  return [
    'body',
    'caption',
    'content',
    'messagebody',
    'messagetext',
    'quotedbody',
    'quotedtext'
  ].includes(normalized);
}

function redactString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b[\w.+-]+@(?:c\.us|g\.us|lid)\b/gi, '[wid]')
    .replace(/\/app\/data\/wwebjs_auth\/[^\s'")]+/gi, '/app/data/wwebjs_auth/[redacted]')
    .replace(/https?:\/\/[^\s?]+?\?[^)\s]+/gi, (match) => `${match.split('?')[0]}?[redacted]`)
    .replace(/\+?\d[\d ().-]{5,}\d/g, '[number]');
}
