const SENSITIVE_KEY_PATTERN = /(token|secret|password|pass|auth|credential|apikey|api_key|key|session|cookie|csrf|bearer|qr)/i;

const REDACTED_VALUE = '[redacted]';

export function redactAuditValue(value: unknown, parentKey?: string | undefined): unknown {
  if (parentKey && isSensitiveAuditKey(parentKey)) {
    return REDACTED_VALUE;
  }

  if (typeof value === 'string') {
    return redactAuditString(value);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactAuditValue(entry, parentKey));
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = redactAuditValue(entry, key);
  }
  return result;
}

export function summarizeAuditValue(
  value: unknown,
  maxLength = 160
): { text: string; truncated: boolean } {
  const rendered = stableStringify(redactAuditValue(value)) ?? '';
  if (rendered.length <= maxLength) {
    return { text: rendered, truncated: false };
  }
  return {
    text: `${rendered.slice(0, Math.max(0, maxLength - 1))}…`,
    truncated: true
  };
}

export function isSensitiveAuditKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function redactAuditString(value: string): string {
  const trimmed = value.trim();
  if (/^bearer\s+/i.test(trimmed)) {
    return REDACTED_VALUE;
  }
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed) && trimmed.length >= 24) {
    return REDACTED_VALUE;
  }
  if (/(session|cookie|csrf|qr)=/i.test(trimmed)) {
    return REDACTED_VALUE;
  }
  return value;
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return '';
  }
  return JSON.stringify(sortObjectKeys(value));
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortObjectKeys(entry)])
  );
}
