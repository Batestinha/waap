import type { PluginTextVariableSetOffer } from '../../../../pluginRuntime/manager/pluginIntegrationSettings';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { Alert, Collapse, Select, Space, Typography } from '@m3/ui';
import { isLocalizedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import type { OperatorControlBuilderSaveOptions } from '../builders/operatorControlBuilderRegistry';
import type { ControlValueResponse } from '../types';
import type { JsonRecord } from './value';
import { errorMessage } from '../api/client';
import { useOperatorDraftActivity } from '../app/editActivity';

export type TextPath = Array<string | number>;
export const textAt = (value: unknown, path: TextPath): unknown => path.reduce<unknown>((row, key) => row && typeof row === 'object' ? (row as Record<string | number, unknown>)[key] : undefined, value);
export const languageName = (locale: string) => `${new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale} (${locale})`;
export interface TextDraft { value: string; baseline: string | undefined; error?: string; }
export const ConfiguredTextContext = createContext<{
  config: JsonRecord; controls: ControlValueResponse[]; communityLocale: string; target: string;
  drafts: Map<string, TextDraft>;
  replyPreviews?: boolean | undefined;
  save: (config: JsonRecord, message?: string, options?: OperatorControlBuilderSaveOptions) => Promise<void>;
  /** Core API 0.3.73: the peers' text variable sets this plugin's texts may offer (integration-text.ts). */
  textVariableSets?: PluginTextVariableSetOffer[] | undefined;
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
  const languages = [...new Set([props.communityLocale, ...Object.keys(props.values)])].filter(value => value !== props.source);
  const selected = languages.includes(locale) ? locale : languages[0] ?? props.source;
  return <Space direction="vertical" className="full-width">
    {props.communityLocale === props.source ? <Typography.Text type="secondary">The community uses your original wording unchanged.</Typography.Text> : null}
    {languages.length ? <Collapse size="small" items={[{ key: 'translation', label: 'Translated wording', children: <Space direction="vertical" className="full-width">
      <Select aria-label="Translation preview language" value={selected} onChange={setLocale}
        options={languages.map(value => ({ value, label: `${languageName(value)}${value === props.communityLocale ? ' · Community language' : ''}` }))} />
      <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{selected ? props.values[selected] ?? 'No saved translation yet.' : ''}</Typography.Paragraph>
      <Typography.Text type="secondary">Original: {languageName(props.source)}. Only other languages are translated.</Typography.Text>
    </Space> }]} /> : null}
  </Space>;
}

/** Changing the label preserves the authored text, including deliberate wording.
 * It never promotes a generated translation to become the original. */
export function OriginalLanguageControl(props: { path: TextPath; disabled?: boolean | undefined }) {
  const context = useContext(ConfiguredTextContext);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  useOperatorDraftActivity({ saving });
  if (!context) return null;
  const value = textAt(context.config, props.path);
  if (!isLocalizedText(value)) return null;
  const control = context.controls.find(row => {
    const storage = row.descriptor.storage;
    return row.descriptor.configurable && storage.kind === 'plugin-scope-config'
      && storage.path.split('.').every((part, index) => part === props.path[index]);
  });
  if (!control || control.descriptor.storage.kind !== 'plugin-scope-config') return null;
  const rootLength = control.descriptor.storage.path.split('.').length;
  const locales = new Set([value.defaultLocale, context.communityLocale, ...Object.keys(value.$text)]);
  // Existing languages have readable labels; a language tag can add any other
  // locale without hard-coding the community's language into the editor.
  try { if (/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(search)) locales.add(Intl.getCanonicalLocales(search)[0]!); } catch { /* incomplete search */ }
  const change = async (sourceLocale: string) => {
    if (pending.current || sourceLocale === value.defaultLocale) return;
    pending.current = true; setSaving(true); setError('');
    const fieldPath = [...props.path.slice(rootLength), '$text', value.defaultLocale];
    const fieldGuards = props.path.flatMap((part, index) => {
      if (typeof part !== 'number') return [];
      const row = textAt(context.config, props.path.slice(0, index + 1)) as JsonRecord;
      const identity = typeof row?.id === 'string' ? 'id' : typeof row?.key === 'string' ? 'key' : undefined;
      return identity ? [{ path: [...props.path.slice(rootLength, index + 1), identity], expectedValue: row[identity] as string }] : [];
    });
    try {
      await context.save(context.config, '', { reloadControls: false, fieldEdit: {
        controlId: control.descriptor.id, fieldPath, fieldGuards, sourceLocale, translateFromSource: true,
        expectedValue: value.$text[value.defaultLocale], value: value.$text[value.defaultLocale]
      } });
    } catch (reason) { setError(errorMessage(reason)); }
    finally { pending.current = false; setSaving(false); }
  };
  return <Space direction="vertical" className="full-width">
    <Space wrap><Typography.Text>Original language</Typography.Text>
      <Select aria-label="Original language" showSearch optionFilterProp="label" onSearch={setSearch}
        value={value.defaultLocale} loading={saving} disabled={props.disabled || saving}
        options={[...locales].map(locale => ({ value: locale, label: languageName(locale) }))}
        onChange={locale => void change(locale)} style={{ minWidth: 220 }} /></Space>
    <Typography.Text type="secondary">Choose the language you wrote in. Your original text stays unchanged. Search by name or language tag.</Typography.Text>
    {error ? <Alert type="error" message="Original language was not saved" description={error} /> : null}
  </Space>;
}

export function ConfiguredTextPreview(props: { path?: TextPath | undefined; sourceText?: string | undefined }) {
  const context = useContext(ConfiguredTextContext);
  const prefix = useContext(ConfiguredTextPathContext);
  if (!context || !props.path) return null;
  const path = [...prefix, ...props.path];
  const value = textAt(context.config, path);
  return isLocalizedText(value) ? <>
    <OriginalLanguageControl path={path} disabled={props.sourceText !== undefined && props.sourceText !== value.$text[value.defaultLocale]} />
    <TranslationPreview values={value.$text} source={value.defaultLocale} communityLocale={context.communityLocale} />
  </> : null;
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
