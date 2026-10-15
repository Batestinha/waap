import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, List, Select, Space, Tag, Typography } from 'antd';
import type { TemplateMentionCapabilities } from '../../../../../../packages/plugin-sdk/src/templates';
import { isLocalizedText, savedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import { BuilderTokenTemplateInput, type BuilderTemplateVariable } from '../components/GuidedBuilder';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../components/WorkbenchLayout';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';
import { errorMessage } from '../api/client';
import { useOperatorDraftActivity } from '../app/editActivity';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

export interface TextEditorCapabilities { variables: BuilderTemplateVariable[]; mentions?: TemplateMentionCapabilities | undefined; dialect?: 'token-substitution-v1' | 'conditional-values-v2' | undefined; activation?: 'always' | 'when-used' | undefined; maxLength?: number | undefined; }
interface TextEntry { catalogKey?: string; id: string; label: string; topic: string; destination: string; profile: string; path: Array<string | number>; values: Record<string, string>; variables: string[]; dialect: 'token-substitution-v1' | 'conditional-values-v2'; }
const humanize = (value: string) => value.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[._-]/gu, ' ').replace(/^./u, char => char.toUpperCase());

export function ConfiguredMessagesBuilder(props: OperatorControlBuilderProps & { textCapabilities?: (profile: JsonRecord | undefined, path: Array<string | number>) => TextEditorCapabilities }) {
  const messages = asRecord(props.config.messages);
  const locales = Object.keys(asRecord(messages.catalogs));
  const [locale, setLocale] = useState(stringValue(messages.defaultLocale, 'en'));
  const [query, setQuery] = useState('');
  const [newLocale, setNewLocale] = useState('');
  const [localeError, setLocaleError] = useState('');
  const [topic, setTopic] = useState('');
  const [profile, setProfile] = useState('');
  const [destination, setDestination] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const drafts = useRef(new Map<string, string>());
  const entries = useMemo(() => collectTextEntries(props.config, props.control.descriptor.ui.textDefinitions ?? []), [props.config, props.control]);
  const selected = entries.find(entry => entry.id === selectedId) ?? entries[0];
  const visible = entries.filter(entry => (!topic || entry.topic === topic) && (!profile || entry.profile === profile) && (!destination || entry.destination === destination)
    && `${entry.label} ${entry.id} ${Object.values(entry.values).join(' ')}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const choices = (field: 'topic' | 'profile' | 'destination') => [...new Set(entries.map(entry => entry[field]))].map(value => {
    const row = field === 'profile' ? asArray(props.config.eventProfiles).map(asRecord).find(row => row.id === value) : undefined;
    return { value, label: row && isLocalizedText(row.label) ? savedText(row.label, locale) : value };
  });
  const rawProfile = asArray(props.config.eventProfiles).map(asRecord).find(row => stringValue(row.id) === selected?.profile);
  const capabilities: TextEditorCapabilities = selected && !selected.catalogKey && props.textCapabilities
    ? props.textCapabilities(rawProfile, selected.path) : { variables: (selected?.variables ?? []).map(token => ({ token, label: humanize(token), sampleValue: `[${humanize(token)}]` })), dialect: selected?.dialect };
  const addLocale = async () => {
    let code = newLocale.trim();
    try { code = Intl.getCanonicalLocales(code)[0] ?? code; } catch { setLocaleError('Use a language code such as en, pt-PT or es.'); return; }
    if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(code)) { setLocaleError('Use a language code such as en, pt-PT or es.'); return; }
    if (locales.includes(code)) { setLocale(code); setNewLocale(''); return; }
    const next = structuredClone(props.config);
    const catalog = asRecord(next.messages);
    catalog.catalogs = { ...asRecord(catalog.catalogs), [code]: structuredClone(asRecord(catalog.catalogs)[stringValue(catalog.defaultLocale, 'en')]) };
    next.messages = catalog;
    try { await props.onConfigSaved(next, '', { reloadControls: false, changedConfigPaths: ['messages'] }); setLocale(code); setNewLocale(''); setLocaleError(''); }
    catch (error) { setLocaleError(errorMessage(error)); }
  };
  return <Space direction="vertical" className="full-width" size="middle">
    <Typography.Text type="secondary">Saved wording belongs to this community. Updates keep your text; missing language variants use the saved default language.</Typography.Text>
    <Space wrap>
      <Input.Search aria-label="Search messages" placeholder="Search name, key or text" value={query} onChange={event => setQuery(event.target.value)} />
      <Select aria-label="Message language" value={locale} options={locales.map(value => ({ value, label: value }))} onChange={setLocale} />
      <Select aria-label="Topic" placeholder="All topics" allowClear value={topic || undefined} options={choices('topic')} onChange={value => setTopic(value ?? '')} style={{ minWidth: 160 }} />
      <Select aria-label="Profile" placeholder="All profiles" allowClear value={profile || undefined} options={choices('profile')} onChange={value => setProfile(value ?? '')} style={{ minWidth: 160 }} />
      <Select aria-label="Destination" placeholder="All destinations" allowClear value={destination || undefined} options={choices('destination')} onChange={value => setDestination(value ?? '')} style={{ minWidth: 160 }} />
    </Space>
    <Space><Input aria-label="New language code" value={newLocale} placeholder="Language code" onChange={event => setNewLocale(event.target.value)} /><Button onClick={() => void addLocale()}>Add language from saved default</Button></Space>
    {localeError ? <Alert type="error" message={localeError} /> : null}
    <WorkbenchLayout rail={<EntityRail title={`${visible.length} messages`}><List dataSource={visible} renderItem={entry =>
      <List.Item><Button type={selected?.id === entry.id ? 'primary' : 'text'} style={{ whiteSpace: 'normal', height: 'auto', textAlign: 'left' }} onClick={() => setSelectedId(entry.id)}>{entry.label}</Button></List.Item>} /></EntityRail>}
      workspace={<EntityWorkspace title={selected?.label ?? 'Messages'}>{selected ? <SavedTextEditor key={`${selected.id}:${locale}`} {...props}
        entry={selected} locale={locale} capabilities={capabilities} drafts={drafts.current} /> : null}</EntityWorkspace>} />
  </Space>;
}

function SavedTextEditor(props: OperatorControlBuilderProps & { entry: TextEntry; locale: string; capabilities: TextEditorCapabilities; drafts: Map<string, string> }) {
  const { entry, locale } = props;
  const fallback = stringValue(asRecord(props.config.messages).defaultLocale, 'en');
  const [draft, setDraft] = useState(props.drafts.get(`${entry.id}:${locale}`) ?? entry.values[locale] ?? entry.values[fallback] ?? '');
  const saved = useRef(entry.values[locale]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const dirty = draft !== (saved.current ?? entry.values[fallback] ?? '');
  useOperatorDraftActivity({ dirty, saving });
  const save = async () => {
    if (!dirty || pending.current || error) return;
    pending.current = true; setSaving(true);
    const next = structuredClone(props.config);
    const path = entry.catalogKey ? ['messages', 'catalogs', locale, entry.catalogKey] : [...entry.path, locale];
    let parent = next as Record<string | number, unknown>;
    for (const part of path.slice(0, -1)) parent = parent[part] as Record<string | number, unknown>;
    parent[path.at(-1)!] = draft;
    const control = props.controls.filter(row => row.descriptor.storage.kind === 'plugin-scope-config')
      .find(row => {
        const storage = row.descriptor.storage;
        return storage.kind === 'plugin-scope-config' && storage.path.split('.').every((part, index) => part === path[index]);
      });
    try {
      if (!control || control.descriptor.storage.kind !== 'plugin-scope-config') throw new Error('No editable control owns this message.');
      const rootLength = control.descriptor.storage.path.split('.').length;
      const fieldGuards: Array<{ path: Array<string | number>; expectedValue: string }> = [];
      for (let index = rootLength; index < path.length; index += 1) {
        if (typeof path[index] !== 'number') continue;
        const row = asRecord(path.slice(0, index + 1).reduce<unknown>((value, key) => (value as Record<string | number, unknown>)[key], props.config));
        const key = typeof row.id === 'string' ? 'id' : typeof row.key === 'string' ? 'key' : '';
        if (key) fieldGuards.push({ path: [...path.slice(rootLength, index + 1), key], expectedValue: row[key] as string });
      }
      await props.onConfigSaved(next, '', { reloadControls: false, fieldEdit: {
        controlId: control.descriptor.id, fieldGuards, fieldPath: path.slice(control.descriptor.storage.path.split('.').length),
        expectedValue: saved.current ?? null, value: draft
      } });
      saved.current = draft;
      if (props.drafts.get(`${entry.id}:${locale}`) === draft) props.drafts.delete(`${entry.id}:${locale}`);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { pending.current = false; setSaving(false); }
  };
  useEffect(() => { if (!dirty || error) return; const timer = window.setTimeout(() => void save(), 700); return () => window.clearTimeout(timer); }, [draft, dirty, error, saving]);
  return <Space direction="vertical" className="full-width" size="middle">
    <Typography.Text type="secondary" copyable>{entry.id}</Typography.Text>
    <Space><Tag>{entry.topic}</Tag><Tag>{entry.destination}</Tag><Tag>{locale}</Tag></Space>
    {entry.values[locale] === undefined ? <Alert type="info" message={`Showing saved ${fallback} wording. Editing creates a ${locale} variant.`} /> : null}
    <BuilderTokenTemplateInput label={entry.label} value={draft} variables={props.capabilities.variables} conditionVariables={props.capabilities.variables}
      templateDialect={props.capabilities.dialect ?? entry.dialect} mentions={props.capabilities.mentions}
      templateActivation={props.capabilities.activation} maxLength={props.capabilities.maxLength} mentionSupport={Boolean(props.capabilities.mentions)} multiline onCommit={() => void save()} onChange={value => { props.drafts.set(`${entry.id}:${locale}`, value); setDraft(value); }}
      preview={draft.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, token: string) => props.capabilities.variables.find(variable => variable.token === token)?.sampleValue ?? match)} />
    {error ? <Alert type="error" message="Draft kept; text has not been saved" description={error} action={<Button onClick={() => setError('')}>Retry</Button>} />
      : <Typography.Text type="secondary">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Saved'}</Typography.Text>}
  </Space>;
}

function collectTextEntries(config: JsonRecord, definitions: NonNullable<OperatorControlBuilderProps['control']['descriptor']['ui']['textDefinitions']>): TextEntry[] {
  const entries: TextEntry[] = [];
  const catalogs = asRecord(asRecord(config.messages).catalogs);
  for (const definition of [...definitions].sort((a, b) => a.order - b.order)) {
    entries.push({ ...definition, catalogKey: definition.key, id: definition.key, profile: 'Common', dialect: 'token-substitution-v1',
      path: ['messages', 'catalogs'], values: Object.fromEntries(Object.entries(catalogs).flatMap(([locale, catalog]) => typeof asRecord(catalog)[definition.key] === 'string' ? [[locale, asRecord(catalog)[definition.key] as string]] : [])), variables: definition.variables });
    // Catalogs are language first, unlike authored localized values; normalize the
    // editor path below when submitting, without interpreting dots in message keys.
  }
  function walk(value: unknown, path: Array<string | number>, profile: string, labels: string[], identity: Array<string | number>) {
    if (isLocalizedText(value)) {
      entries.push({ id: identity.join('.'), label: labels.join(' / '), topic: path[0] === 'eventProfiles' ? 'Profile wording' : 'Announcements',
        profile, destination: /titleTemplate|label/u.test(String(path.at(-1))) ? 'Title or option' : 'Message', path: [...path, '$text'], values: value.$text,
        variables: [...new Set(Object.values(value.$text).flatMap(text => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/gu)].map(match => match[1]!)))], dialect: 'conditional-values-v2' });
      return;
    }
    if (Array.isArray(value)) return value.forEach((item, index) => { const row = asRecord(item); const name = isLocalizedText(row.label) ? savedText(row.label, 'en') : stringValue(row.id ?? row.key, String(index + 1));
      walk(item, [...path, index], path.length === 1 && path[0] === 'eventProfiles' ? stringValue(row.id, profile) : profile, [...labels, name], [...identity, stringValue(row.id ?? row.key, String(index))]); });
    if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) if (key !== 'messages') walk(item, [...path, key], profile, [...labels, humanize(key)], [...identity, key]);
  }
  walk(config, [], 'Common', [], []);
  return entries;
}
