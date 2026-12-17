import { ActionIcon } from '../components/ActionIcon';
import type { WhatsAppTextSurface } from '../../../../../../packages/plugin-sdk/src/text-surfaces';
import { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, List, Select, Space, Tag, Typography } from '@m3/ui';
import { ArrowLeft, ListFilter } from 'lucide-react';
import type { TemplateMentionCapabilities } from '../../../../../../packages/plugin-sdk/src/templates';
import { isLocalizedText, savedText } from '../../../../../../packages/plugin-sdk/src/configuration';
import { BuilderTokenTemplateInput, type BuilderTemplateVariable } from '../components/GuidedBuilder';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../components/WorkbenchLayout';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';
import { errorMessage } from '../api/client';
import { useOperatorDraftActivity } from '../app/editActivity';
import { ConfiguredTextContext, OriginalLanguageControl, TranslationPreview } from '../components/ConfiguredTextContext';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';
import { MessageAttachmentRail } from './MessageAttachmentRail';
import { flushTextTranslation } from '../components/TextTranslationNotice';

export interface TextEditorCapabilities {
  placeholder?: string;
  tokenChips?: boolean;
  choicePreview?: { labels: string[]; more: boolean; scope?: string };
  /** A catalog with no available parent can still show its scoped preview. */
  hideEmptyPicker?: boolean;
  variables: BuilderTemplateVariable[]; mentions?: TemplateMentionCapabilities | undefined; dialect?: 'token-substitution-v1' | 'conditional-values-v2' | undefined; activation?: 'always' | 'when-used' | undefined; maxLength?: number | undefined;
  /** Core API 0.3.73: where the text goes in WhatsApp, and other plugins' text variable sets it offers. */
  surface?: WhatsAppTextSurface | undefined; integrationSets?: string[] | undefined; }
interface TextEntry { catalogKey?: string; id: string; label: string; topic: string; destination: string; profile: string; path: Array<string | number>; values: Record<string, string>; defaultLocale: string; variables: string[]; dialect: 'token-substitution-v1' | 'conditional-values-v2'; }
const humanize = (value: string) => value.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[._-]/gu, ' ').replace(/^./u, char => char.toUpperCase());

const languageName = (locale: string) => `${new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale} (${locale})`;

export function ConfiguredMessagesBuilder(props: OperatorControlBuilderProps & { communityLocale: string; textCapabilities?: (profile: JsonRecord | undefined, path: Array<string | number>) => TextEditorCapabilities | undefined }) {
  const messages = asRecord(props.config.messages);
  const automatic = props.control.descriptor.storage.kind === 'message-catalog' && messages.namespace === 'core';
  const locale = stringValue(messages.defaultLocale, 'en');
  const context = useContext(ConfiguredTextContext);
  const profileReplies = context?.replyPreviews === true;
  const target = context?.target ?? '';
  const [showEditor, setShowEditor] = useState(Boolean(target));
  const pickerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const filterId = useId();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [query, setQuery] = useState('');
  // A sticky search bar can be thousands of pixels down the list. Bring the
  // filter controls and first matches back under it without stealing focus.
  const revealResults = () => {
    const picker = pickerRef.current;
    if (picker && picker.getBoundingClientRect().top < 0) picker.scrollIntoView({ block: 'start' });
  };
  const [topic, setTopic] = useState('');
  const [profile, setProfile] = useState('');
  const [destination, setDestination] = useState('');
  const filterCount = [topic, profile, destination].filter(Boolean).length;
  const clearFilters = () => { setTopic(''); setProfile(''); setDestination(''); };
  const filterLabel = profileReplies ? 'Filter replies' : 'Filter messages';
  const [selectedId, setSelectedId] = useState(target);
  useEffect(() => { if (target) { setSelectedId(target); setShowEditor(true); } }, [target]);
  const drafts = useRef(new Map<string, string>());
  const revealOnSmallScreen = (target: HTMLElement | null) => {
    if (!target || target.closest('.configured-messages-builder')!.clientWidth >= 660) return;
    window.requestAnimationFrame(() => {
      target.scrollIntoView({ block: target.tagName === 'BUTTON' ? 'center' : 'start' });
      target.focus({ preventScroll: true });
    });
  };
  const entries = useMemo(() => collectTextEntries(props.config, props.control.descriptor.ui.textDefinitions ?? []), [props.config, props.control]);
  const selected = entries.find(entry => entry.id === selectedId) ?? (profileReplies ? undefined : entries[0]);
  const visible = entries.filter(entry => (!topic || entry.topic === topic) && (!profile || entry.profile === profile) && (!destination || entry.destination === destination)
    && `${entry.label} ${entry.id} ${Object.values(entry.values).join(' ')}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const choices = (field: 'topic' | 'profile' | 'destination') => [...new Set(entries.map(entry => entry[field]))].map(value => {
    const row = field === 'profile' ? asArray(props.config.eventProfiles).map(asRecord).find(row => row.id === value) : undefined;
    return { value, label: row && isLocalizedText(row.label) ? savedText(row.label, locale) : value };
  });
  const rawProfile = asArray(props.config.eventProfiles).map(asRecord).find(row => stringValue(row.id) === selected?.profile);
  const capabilities: TextEditorCapabilities = selected?.catalogKey
    ? { variables: (selected.variables ?? []).map(token => ({ token, label: humanize(token), sampleValue: `[${humanize(token)}]` })), dialect: 'conditional-values-v2', mentions: { people: true, groups: true, all: true } }
    : (selected && props.textCapabilities?.(rawProfile, selected.path))
      ?? { variables: (selected?.variables ?? []).map(token => ({ token, label: humanize(token), sampleValue: `[${humanize(token)}]` })), dialect: selected?.dialect };
  return <Space direction="vertical" className="full-width configured-messages-builder" size="middle">
    <WorkbenchLayout className={`configured-messages-workbench${showEditor ? ' is-editing' : ''}`}
      rail={<div ref={pickerRef} tabIndex={-1} className="configured-messages-picker"><EntityRail title={profileReplies ? "Replies and notices" : `${visible.length} messages`}>
        <div className="message-directory">
          <div className="message-search-row">
            <Input.Search aria-label={profileReplies ? "Search replies" : "Search messages"}
              placeholder={profileReplies ? "Search replies" : `Search ${entries.length} messages`} value={query} onChange={event => { revealResults(); setQuery(event.target.value); }} />
            <Button icon={<ListFilter size={18} />} title={filterLabel} aria-label={filterCount ? `${filterLabel} (${filterCount} active)` : filterLabel}
              aria-expanded={filtersOpen} aria-controls={filterId} type={filterCount ? 'primary' : 'default'}
              onClick={() => { revealResults(); setFiltersOpen(open => !open); }}>{filterCount || null}</Button>
          </div>
          <div id={filterId} hidden={!filtersOpen}>
            <Space direction="vertical" className="full-width">
              <Select aria-label="Topic" placeholder="All topics" allowClear value={topic || undefined} options={choices('topic')} onChange={value => setTopic(value ?? '')} className="full-width" />
              <Select aria-label="Profile" placeholder="All profiles" allowClear value={profile || undefined} options={choices('profile')} onChange={value => setProfile(value ?? '')} className="full-width" />
              <Select aria-label="Destination" placeholder="All destinations" allowClear value={destination || undefined} options={choices('destination')} onChange={value => setDestination(value ?? '')} className="full-width" />
              {filterCount > 0 && <Button onClick={clearFilters}>Clear filters</Button>}
            </Space>
          </div>
          {visible.length > 0 && (query || filterCount > 0) && <Typography.Text type="secondary" role="status">{visible.length} of {entries.length}</Typography.Text>}
          {!visible.length && <div role="status">No matches. <Button type="link" onClick={() => { setQuery(''); clearFilters(); }}>Reset search and filters</Button></div>}
          <div className="configured-messages-list" role="region" aria-label="Available messages" tabIndex={0}>
            {visible.length > 0 && <List dataSource={visible} renderItem={entry => <List.Item key={entry.id}>
              <Button block type={selected?.id === entry.id ? 'primary' : 'text'} aria-pressed={selected?.id === entry.id}
                onClick={() => { setSelectedId(entry.id); setShowEditor(true); revealOnSmallScreen(editorRef.current); }}>
                {profileReplies ? <span className="profile-reply-preview">
                  <strong>{entry.label}</strong>
                  <span>{entry.values[entry.defaultLocale] || 'Uses the default wording'}</span>
                </span> : entry.label}
              </Button>
            </List.Item>} />}
          </div>
        </div>
      </EntityRail></div>}
      workspace={<div ref={editorRef} tabIndex={-1} className="configured-messages-editor">
        <div className="message-return"><Button className="configured-messages-back" icon={<ArrowLeft size={16} />}
          onClick={() => { setShowEditor(false); revealOnSmallScreen(pickerRef.current?.querySelector<HTMLButtonElement>('.configured-messages-list [aria-pressed="true"]') ?? pickerRef.current); }}>{profileReplies ? 'Back to replies' : 'Back to messages'}</Button></div>
        <EntityWorkspace title={selected?.label ?? (profileReplies ? 'Choose a reply' : 'Messages')}>
          <Space direction="vertical" className="full-width" size="middle">
            {selected ? <Space wrap><Typography.Text strong>{languageName(selected.defaultLocale)} source</Typography.Text>
              {automatic && !profileReplies ? <Tag color="blue">Automatic translation</Tag> : null}</Space>
              : profileReplies ? <Typography.Text type="secondary">Open a reply to edit its wording and see its translations.</Typography.Text> : null}
            {selected ? <SavedTextEditor key={`${selected.id}:${selected.defaultLocale}`} {...props}
              automatic={automatic} entry={selected} locale={selected.defaultLocale} capabilities={capabilities} drafts={drafts.current} /> : null}
          </Space>
        </EntityWorkspace>
      </div>} />
  </Space>;
}

function SavedTextEditor(props: OperatorControlBuilderProps & { automatic: boolean; entry: TextEntry; locale: string; communityLocale: string; capabilities: TextEditorCapabilities; drafts: Map<string, string> }) {
  const { entry, locale } = props;
  const fallback = stringValue(asRecord(props.config.messages).defaultLocale, 'en');
  const [draft, setDraft] = useState(props.drafts.get(`${entry.id}:${locale}`) ?? entry.values[locale] ?? entry.values[fallback] ?? '');
  const saved = useRef(entry.values[locale]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const dirty = draft !== (saved.current ?? entry.values[fallback] ?? '');
  useOperatorDraftActivity({ dirty, saving });
  const save = async (force = false, retry = false) => {
    if ((!dirty && !force) || pending.current || (error && !retry)) return;
    pending.current = true; setSaving(true);
    const next = structuredClone(props.config);
    const path = entry.catalogKey ? ['messages', 'catalogs', locale, entry.catalogKey] : [...entry.path, locale];
    let parent = next as Record<string | number, unknown>;
    for (const part of path.slice(0, -1)) parent = parent[part] as Record<string | number, unknown>;
    parent[path.at(-1)!] = draft;
    const control = props.controls.find(row => {
        const storage = row.descriptor.storage;
        return storage.kind === 'message-catalog' ? row.descriptor.id === props.control.descriptor.id
          : storage.kind === 'plugin-scope-config' && storage.path.split('.').every((part, index) => part === path[index]);
      });
    try {
      if (!control || !['plugin-scope-config', 'message-catalog'].includes(control.descriptor.storage.kind)) throw new Error('No editable control owns this message.');
      const rootLength = control.descriptor.storage.kind === 'plugin-scope-config' ? control.descriptor.storage.path.split('.').length : 1;
      const fieldGuards: Array<{ path: Array<string | number>; expectedValue: string }> = [];
      for (let index = rootLength; index < path.length; index += 1) {
        if (typeof path[index] !== 'number') continue;
        const row = asRecord(path.slice(0, index + 1).reduce<unknown>((value, key) => (value as Record<string | number, unknown>)[key], props.config));
        const key = typeof row.id === 'string' ? 'id' : typeof row.key === 'string' ? 'key' : '';
        if (key) fieldGuards.push({ path: [...path.slice(rootLength, index + 1), key], expectedValue: row[key] as string });
      }
      await props.onConfigSaved(next, '', { reloadControls: false, fieldEdit: {
        controlId: control.descriptor.id, fieldGuards, translateFromSource: true, fieldPath: path.slice(rootLength),
        expectedValue: saved.current ?? null, value: draft
      } });
      saved.current = draft;
      if (props.drafts.get(`${entry.id}:${locale}`) === draft) props.drafts.delete(`${entry.id}:${locale}`);
      // "Update translations" asks for them now, not after the quiet period that follows typing.
      if (force && props.automatic) await flushTextTranslation({ controlId: control.descriptor.id, runtimeBindingId: stringValue(props.context.runtimeBindingId),
        scopeId: stringValue(props.context.scopeId) || undefined }).catch(() => undefined);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { pending.current = false; setSaving(false); }
  };
  useEffect(() => { if (!dirty || error) return; const timer = window.setTimeout(() => void save(), 700); return () => window.clearTimeout(timer); }, [draft, dirty, error, saving]);
  return <Space direction="vertical" className="full-width" size="middle">
    <BuilderTokenTemplateInput label={entry.label} value={draft} variables={props.capabilities.variables} conditionVariables={props.capabilities.variables}
      templateDialect={props.capabilities.dialect ?? entry.dialect} tokenChips={props.capabilities.tokenChips} mentions={props.capabilities.mentions}
      templateActivation={props.capabilities.activation} maxLength={props.capabilities.maxLength} surface={props.capabilities.surface} integrationSets={props.capabilities.integrationSets} mentionSupport={Boolean(props.capabilities.mentions)} multiline onCommit={() => void save()} onChange={value => { props.drafts.set(`${entry.id}:${locale}`, value); setDraft(value); }}
      preview={draft.replace(/\{([A-Za-z0-9_]+)\}/gu, (match, token: string) => props.capabilities.variables.find(variable => variable.token === token)?.sampleValue ?? match)} />
    {error ? <Alert type="error" message="Draft kept; text has not been saved" description={error} action={<Button onClick={() => { setError(''); void save(true, true); }}>Retry</Button>} />
      : <Typography.Text type="secondary" role="status">{saving ? 'Saving…' : dirty ? 'Unsaved changes' : 'Saved'}</Typography.Text>}
    <Typography.Text type="secondary">{props.automatic
      ? 'Translations update automatically about 30 seconds after editing.'
      : 'Built-in messages use the recipient’s language. Your edits appear as written in every language.'}</Typography.Text>
    <details className="message-metadata">
      <summary>Message details</summary>
      <Space wrap><Tag>{entry.topic}</Tag><Tag>{entry.destination}</Tag>
        <Typography.Text type="secondary" copyable>{entry.id}</Typography.Text>
      </Space>
    </details>
    {(entry.catalogKey || entry.destination === 'Message') && stringValue(props.context.runtimeBindingId)
      ? <MessageAttachmentRail runtimeBindingId={stringValue(props.context.runtimeBindingId)} scopeId={stringValue(props.context.scopeId)} slotKey={entry.catalogKey ?? `${props.control.descriptor.id}:${entry.id}`} />
      : null}
    {!entry.catalogKey ? <OriginalLanguageControl path={entry.path.slice(0, -1)} disabled={saving || dirty} /> : null}
    <TranslationPreview values={entry.values} source={entry.defaultLocale} communityLocale={props.communityLocale} />
    {props.automatic ? <Button icon={<ActionIcon name="refresh" />} disabled={saving || dirty || Boolean(error)} onClick={() => void save(true)}>Update translations</Button> : null}
    {props.automatic && (saving || dirty) ? <Typography.Text type="secondary">These are the last translations. New ones follow about 30 seconds after you stop editing.</Typography.Text> : null}
  </Space>;
}

function collectTextEntries(config: JsonRecord, definitions: NonNullable<OperatorControlBuilderProps['control']['descriptor']['ui']['textDefinitions']>): TextEntry[] {
  const entries: TextEntry[] = [];
  const catalogs = asRecord(asRecord(config.messages).catalogs);
  for (const definition of [...definitions].sort((a, b) => a.order - b.order)) {
    entries.push({ ...definition, catalogKey: definition.key, id: definition.key, profile: 'Common', dialect: 'conditional-values-v2',
      defaultLocale: stringValue(asRecord(config.messages).defaultLocale, 'en'), path: ['messages', 'catalogs'], values: Object.fromEntries(Object.entries(catalogs).flatMap(([locale, catalog]) => typeof asRecord(catalog)[definition.key] === 'string' ? [[locale, asRecord(catalog)[definition.key] as string]] : [])), variables: definition.variables });
    // Catalogs are language first, unlike authored localized values; normalize the
    // editor path below when submitting, without interpreting dots in message keys.
  }
  function walk(value: unknown, path: Array<string | number>, profile: string, labels: string[], identity: Array<string | number>) {
    if (isLocalizedText(value)) {
      entries.push({ id: identity.join('.'), label: labels.join(' / '), topic: path[0] === 'eventProfiles' ? 'Profile wording' : 'Announcements',
        profile, destination: /titleTemplate|label/u.test(String(path.at(-1))) ? 'Title or option' : 'Message', path: [...path, '$text'], values: value.$text, defaultLocale: value.defaultLocale,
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
