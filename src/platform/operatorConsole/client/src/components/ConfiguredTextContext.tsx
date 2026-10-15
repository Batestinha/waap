import { createContext, useContext, useState, type ReactNode } from 'react';
import { Collapse, Select, Space, Typography } from 'antd';
import { isLocalizedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import type { OperatorControlBuilderSaveOptions } from '../builders/operatorControlBuilderRegistry';
import type { ControlValueResponse } from '../types';
import type { JsonRecord } from './value';

export type TextPath = Array<string | number>;
export const textAt = (value: unknown, path: TextPath): unknown => path.reduce<unknown>((row, key) => row && typeof row === 'object' ? (row as Record<string | number, unknown>)[key] : undefined, value);
export const languageName = (locale: string) => `${new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale} (${locale})`;
export interface TextDraft { value: string; baseline: string | undefined; error?: string; }
export const ConfiguredTextContext = createContext<{
  config: JsonRecord; controls: ControlValueResponse[]; communityLocale: string; target: string;
  drafts: Map<string, TextDraft>;
  save: (config: JsonRecord, message?: string, options?: OperatorControlBuilderSaveOptions) => Promise<void>;
} | null>(null);
export const ConfiguredTextOwnerContext = createContext<string | undefined>(undefined);
export const ConfiguredTextPathContext = createContext<TextPath>([]);

/** Builders edit source text; the runtime continues choosing recipient languages. */
export function resolveSourceTextTree(value: unknown): unknown {
  if (isLocalizedText(value)) return value.$text[value.defaultLocale];
  if (Array.isArray(value)) return value.map(resolveSourceTextTree);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveSourceTextTree(item)]));
  return value;
}

export function TranslationPreview(props: { values: Record<string, string>; source: string; communityLocale: string }) {
  const [locale, setLocale] = useState(props.communityLocale);
  return <Collapse size="small" items={[{ key: 'translation', label: 'Translated wording', children: <Space direction="vertical" className="full-width">
    <Select aria-label="Translation preview language" value={locale} onChange={setLocale}
      options={[...new Set([props.communityLocale, ...Object.keys(props.values)])].map(value => ({ value, label: `${languageName(value)}${value === props.communityLocale ? ' · Community language' : ''}` }))} />
    <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{props.values[locale] ?? 'No saved translation yet.'}</Typography.Paragraph>
    <Typography.Text type="secondary">Source: {languageName(props.source)}. Translations update when the source is saved.</Typography.Text>
  </Space> }]} />;
}

export function ConfiguredTextPreview(props: { path?: TextPath | undefined }) {
  const context = useContext(ConfiguredTextContext);
  const prefix = useContext(ConfiguredTextPathContext);
  if (!context || !props.path) return null;
  const value = textAt(context.config, [...prefix, ...props.path]);
  return isLocalizedText(value) ? <TranslationPreview values={value.$text} source={value.defaultLocale} communityLocale={context.communityLocale} /> : null;
}

export function ConfiguredTextPath(props: { path: TextPath; children: ReactNode }) {
  const prefix = useContext(ConfiguredTextPathContext);
  return <ConfiguredTextPathContext.Provider value={[...prefix, ...props.path]}>{props.children}</ConfiguredTextPathContext.Provider>;
}

export function configuredTextFields(value: unknown, path: TextPath, label: string): Array<{ path: TextPath; label: string; text: string }> {
  if (isLocalizedText(value)) return [{ path, label, text: Object.values(value.$text).join(' ') }];
  if (Array.isArray(value)) return value.flatMap((item, index) => {
    const name = isLocalizedText(item?.label) ? item.label.$text[item.label.defaultLocale] : item?.label ?? item?.id ?? item?.key ?? String(index + 1);
    return configuredTextFields(item, [...path, index], `${label} / ${name}`);
  });
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => configuredTextFields(item, [...path, key], `${label} / ${key.replace(/([a-z])([A-Z])/g, '$1 $2')}`));
  return [];
}
export function configuredTextTarget(target: string | undefined): TextPath | undefined {
  if (!target?.startsWith('field:')) return undefined;
  try { const value: unknown = JSON.parse(target.slice(6)); return Array.isArray(value) && value.every(item => typeof item === 'string' || Number.isInteger(item)) ? value : undefined; }
  catch { return undefined; }
}
