import type { TemplateConditionVariable } from '../../../../templates/conditionalTemplate';

export interface DateFormat {
  kind: string;
  parts: Record<string, string>;
  presets: { pattern: string; label: string; example: string }[];
  selected: string;
}
export type DateField = TemplateConditionVariable & { dateFormat?: DateFormat; formatOf?: string };

// Keep aliases in the ordinary variable grammar so stored templates work with conditional-values-v2.
export function formattedToken(base: string, pattern: string) {
  return pattern
    ? base + '__fmt_' + pattern.replace(/[^A-Za-z]/gu, (c) => '_' + c.charCodeAt(0).toString(16))
    : base;
}
export function formatPattern(token: string) {
  return (token.split('__fmt_')[1] ?? '').replace(/_([a-f0-9]{2})/gu, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
}
export function formatExample(format: DateFormat, pattern: string): string | undefined {
  const preset = format.presets.find((p) => p.pattern === pattern);
  if (preset) return preset.example;
  if (!pattern || pattern.length > 32) return;
  const keys = Object.keys(format.parts)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  let result = '',
    used = false;
  while (pattern) {
    const key = keys.find((k) => pattern.startsWith(k));
    if (key) {
      used ||= key !== '[h]';
      result += format.parts[key];
      pattern = pattern.slice(key.length);
    } else if (/^[ .,:/-]/u.test(pattern)) {
      result += pattern[0];
      pattern = pattern.slice(1);
    } else return;
  }
  return used ? result : undefined;
}

export function dateVariables(fields: DateField[], source: string): DateField[] {
  if (!source.includes('__fmt_')) return fields;
  const byToken = new Map(fields.map((field) => [field.token, field]));
  for (const match of source.matchAll(/\{((\w+)__fmt_\w{1,96})\}/gu)) {
    const alias = match[1]!,
      base = byToken.get(match[2]!);
    if (!base?.dateFormat || byToken.has(alias)) continue;
    const pattern = formatPattern(alias);
    const sampleValue = formatExample(base.dateFormat, pattern);
    if (sampleValue && formattedToken(base.token, pattern) === alias)
      byToken.set(alias, {
        token: alias,
        formatOf: base.token,
        label: base.label + ' · ' + sampleValue,
        sampleValue,
        optional: base.optional,
      });
  }
  return byToken.size === fields.length ? fields : [...byToken.values()];
}
