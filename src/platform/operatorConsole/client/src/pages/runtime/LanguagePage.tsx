import type { ReactElement } from 'react';
import { Alert, Button, Checkbox, Form, Input, Select, Space } from 'antd';
import { FileCog, Languages, PackageCheck, Trash2, Wrench } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { EmptyState, EntityRow, RowIcon, Section, SettingRow, SettingsSection, StatusLabel, TechnicalDetails } from '../../components/modern';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { withQueryParams } from '../../api/client';

type RunAction = ReturnType<typeof useOperatorActionRunner>['runAction'];
const GLOBAL_SCOPE = { kind: 'GLOBAL', subjectId: 'global' };
const LANGUAGE_PACKS_PATH = '/operations/language-packs';

const revisionErrors: Record<string, string> = {
  no_qualified_model: 'No model is qualified for this language pair.',
  budget: 'AI account or installation budget reached.',
  local_only: 'These Shared Settings require a qualified local model.',
  invalid_output: 'The model returned an invalid translation.',
  account_unavailable: 'The eligible AI accounts are unavailable.',
  source_or_revision_changed: 'The source pack or revision could not be prepared.'
};

export function LanguagePage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const mode = stringValue(asRecord(props.page.rendererOptions).mode) === 'tools' ? 'tools' : 'settings';
  const panel = useOptionalPageData<JsonRecord>(runtimeBindingId ? withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId && mode === 'settings' ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const groups = useOptionalPageData<JsonRecord>(runtimeBindingId && mode === 'settings' ? withQueryParams('/api/v1/groups/tree', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(panel.reload, runtimeBindingId);
  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Choose a bot at the top of the page to manage its language." />;
  }
  return (
    <>
      <AsyncBoundary state={panel}>
        {(data) => mode === 'tools'
          ? <div className="m-page m-page-narrow language-page">
              <GeneratePackSection runAction={actions.runAction} />
              <SourcePacksSection data={data} runAction={actions.runAction} />
              <InstalledPacksSection data={data} runAction={actions.runAction} />
            </div>
          : <div className="m-page m-page-narrow language-page">
              <DefaultLanguageSection data={data} runAction={actions.runAction} />
              <InstalledPacksSection data={data} runAction={actions.runAction} compact />
              <ConversationLanguagesSection runtimeBindingId={runtimeBindingId} data={data} runAction={actions.runAction} scopes={asArray(scopes.data).map(asRecord)} groups={asArray(asRecord(groups.data).groups).map(asRecord)} />
            </div>}
      </AsyncBoundary>
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

function localeLabel(data: JsonRecord, locale: string): string {
  const pack = asArray(data.installedPacks).map(asRecord).find((candidate) => candidate.locale === locale);
  const name = stringValue(pack?.displayName);
  if (name) return name;
  try {
    const display = new Intl.DisplayNames(['en'], { type: 'language' }).of(locale);
    if (display && display !== locale) return display;
  } catch { /* unknown tags fall through */ }
  return locale;
}

function localeChoices(data: JsonRecord, selected = ''): string[] {
  return [...new Set([...asArray(data.installedLocales).map(String), selected, stringValue(data.defaultLocale)].filter(Boolean))];
}

function DefaultLanguageSection(props: { data: JsonRecord; runAction: RunAction }): ReactElement {
  const preferences = asArray(props.data.preferences).map(asRecord);
  const builtIn = stringValue(props.data.defaultLocale, 'en');
  const global = preferences.find((preference) => preference.subjectKind === 'GLOBAL' && preference.subjectId === 'global');
  const current = stringValue(global?.locale, builtIn);
  return (
    <SettingsSection title="Bot language" description="The language the bot uses for its replies, unless Shared Settings, a group or a person has its own language preference below.">
      <SettingRow label="Default language" help={`Built in: ${localeLabel(props.data, builtIn)}. Install more languages under Operations → Language packs.`}>
        <Select
          aria-label="Default language"
          value={current}
          options={localeChoices(props.data, current).map((locale) => ({ value: locale, label: `${localeLabel(props.data, locale)} (${locale})` }))}
          onChange={(locale) => void props.runAction({
            actionId: 'language.set',
            body: { subjectKind: 'GLOBAL', subjectId: 'global', locale },
            confirm: true,
            confirmTitle: 'Change the bot language?',
            confirmContent: `The bot will reply in ${localeLabel(props.data, locale)} wherever no other language is set.`,
            successMessage: 'Bot language updated.'
          })}
        />
      </SettingRow>
    </SettingsSection>
  );
}

function ConversationLanguagesSection(props: { runtimeBindingId: string; data: JsonRecord; runAction: RunAction; scopes: JsonRecord[]; groups: JsonRecord[] }): ReactElement {
  const rows = asArray(props.data.preferences).map(asRecord).filter((preference) => !(preference.subjectKind === 'GLOBAL' && preference.subjectId === 'global'));
  const subject = (row: JsonRecord): { title: string; kind: string } => {
    const id = stringValue(row.subjectId);
    const kind = stringValue(row.subjectKind);
    if (kind === 'SCOPE') return { title: stringValue(props.scopes.find(scope => scope.id === id)?.name, 'A Shared Settings entry'), kind: 'Shared Settings' };
    if (kind === 'GROUP') {
      const group = props.groups.find(candidate => candidate.id === id || candidate.chatId === id);
      return { title: stringValue(group?.displayName, 'A group'), kind: 'Group' };
    }
    if (kind === 'IDENTITY') return { title: 'A person', kind: 'Person' };
    return { title: kind ? kind.charAt(0) + kind.slice(1).toLowerCase() : 'Other', kind: 'Other' };
  };
  return (
    <Section title="Languages for specific conversations" description="Shared Settings, groups and people that use a language other than the default.">
      {rows.length ? <div className="m-list">
        {rows.map((row) => {
          const who = subject(row);
          const locale = stringValue(row.locale);
          return <EntityRow
            key={stringValue(row.id, `${stringValue(row.subjectKind)}:${stringValue(row.subjectId)}`)}
            leading={<RowIcon><Languages size={18} /></RowIcon>}
            title={who.title}
            subtitle={who.kind}
            trailing={row.subjectKind === 'SCOPE' ? <Button type="link" href={withQueryParams('/settings/shared-settings', {
              runtimeBindingId: props.runtimeBindingId, scopeId: stringValue(row.subjectId), scopeTab: 'language'
            })}>{localeLabel(props.data, locale)}</Button> : <Select size="small" aria-label={`Language for ${who.title}`} value={locale} style={{ minWidth: 170 }}
              options={localeChoices(props.data, locale).map(value => ({ value, label: localeLabel(props.data, value) }))}
              onChange={(next) => void props.runAction({
                actionId: 'language.set',
                body: { subjectKind: stringValue(row.subjectKind), subjectId: stringValue(row.subjectId), locale: next },
                confirm: true,
                confirmTitle: `Change the language for ${who.title}?`,
                successMessage: 'Language updated.'
              })} />}
          />;
        })}
      </div> : <EmptyState compact icon={<Languages size={22} />} title="Everyone uses the default language" description="Use the Language tab of a Shared Settings entry to set its language." />}
    </Section>
  );
}

function InstalledPacksSection(props: { data: JsonRecord; runAction: RunAction; compact?: boolean }): ReactElement {
  const navigate = useNavigate();
  const packs = asArray(props.data.installedPacks).map(asRecord);
  const run = (actionId: string, pack: JsonRecord, successMessage: string) => props.runAction({
    actionId,
    body: { locale: stringValue(pack.locale), scope: { kind: stringValue(pack.scopeKind, 'GLOBAL'), subjectId: stringValue(pack.scopeId, 'global') } },
    confirm: actionId === 'language.uninstall',
    ...(actionId === 'language.uninstall' ? { confirmTitle: 'Delete this language pack?', confirmContent: 'Conversations that use it fall back to the default language.' } : {}),
    successMessage
  });
  return (
    <Section
      title="Installed languages"
      description={props.compact ? 'Languages the bot can speak besides its built-in one.' : 'Packs installed for this bot. Disable a pack to stop offering its language without deleting it.'}
      actions={props.compact ? <Button icon={<Wrench size={15} />} onClick={() => navigate(LANGUAGE_PACKS_PATH)}>Language packs</Button> : undefined}
    >
      {packs.length ? <div className="m-list">
        {packs.map((pack) => {
          const enabled = pack.enabled !== false;
          const revisions = asArray(pack.revisions).map(asRecord);
          const act = (id: string, revision: JsonRecord) => props.runAction({ actionId: 'language.revision.' + id,
            body: { revisionId: stringValue(revision.id) }, confirm: true, successMessage: id === 'retry' ? 'Revision queued.' : 'Previous revision restored.' });
          return <div key={stringValue(pack.id, stringValue(pack.locale))}><EntityRow
            leading={<RowIcon tone={enabled ? 'neutral' : 'warning'}><PackageCheck size={18} /></RowIcon>}
            title={stringValue(pack.displayName, stringValue(pack.locale))}
            subtitle={[stringValue(pack.locale), stringValue(pack.version) ? `version ${stringValue(pack.version)}` : '', stringValue(pack.scopeKind, 'GLOBAL') === 'GLOBAL' ? 'everywhere' : 'one Shared Settings entry',
              Number(pack.refreshConflictCount) ? `${stringValue(pack.refreshConflictCount)} conflicts to review` : ''].filter(Boolean).join(' · ')}
            meta={<StatusLabel tone={enabled ? 'ok' : 'neutral'}>{enabled ? 'On' : 'Off'}</StatusLabel>}
            trailing={<Space size={4} wrap>
              <Button size="small" onClick={() => void run(enabled ? 'language.disable' : 'language.enable', pack, enabled ? 'Language turned off.' : 'Language turned on.')}>{enabled ? 'Turn off' : 'Turn on'}</Button>
              {!props.compact ? <Button size="small" onClick={() => void props.runAction({ actionId: 'language.set', body: { subjectKind: 'GLOBAL', subjectId: 'global', locale: stringValue(pack.locale) }, confirm: true, successMessage: 'Bot language updated.' })}>Make default</Button> : null}
              <Button size="small" danger icon={<Trash2 size={14} />} aria-label="Delete language pack" onClick={() => void run('language.uninstall', pack, 'Language pack deleted.')} />
            </Space>}
          />
            {!props.compact && revisions.length > 0 && <details><summary>Translation revisions</summary>
              {revisions.map(revision => <div key={stringValue(revision.id)}>
                <strong>{stringValue(revision.state)}</strong> · {asArray(revision.changedKeysJson).length} changed keys
                {revision.errorCode ? <span> · {revisionErrors[stringValue(revision.errorCode)] ?? 'Translation needs attention.'}</span> : null}
                {['failed', 'rolled_back'].includes(stringValue(revision.state)) && revision.previousId === pack.activeRevisionId &&
                  <Button size="small" onClick={() => void act('retry', revision)}>Retry</Button>}
                {revision.id === pack.activeRevisionId && Boolean(revision.previousId) &&
                  <Button size="small" onClick={() => void act('rollback', revision)}>Restore previous</Button>}
                <ul>{asArray(revision.changedKeysJson).map(asRecord).map(key => <li key={JSON.stringify([key.namespace, key.key])}>{stringValue(key.key)}</li>)}</ul>
              </div>)}
            </details>}
            {!props.compact && asArray(pack.refreshConflictsJson).length > 0 && <details><summary>Wording conflicts</summary><ul>
              {asArray(pack.refreshConflictsJson).map(asRecord).map(conflict => <li key={JSON.stringify([conflict.namespace, conflict.key])}>{stringValue(conflict.key)} · {stringValue(conflict.reason)}</li>)}
            </ul></details>}
          </div>;
        })}
      </div> : <EmptyState compact icon={<PackageCheck size={22} />} title="Only the built-in language" description="Generate or install a pack under Operations → Language packs." />}
    </Section>
  );
}

function SourcePacksSection(props: { data: JsonRecord; runAction: RunAction }): ReactElement {
  const packs = asArray(props.data.sourcePacks).map(asRecord);
  return (
    <Section title="Packs ready to install" description="Packs found in the bot's language pack folder.">
      {packs.length ? <div className="m-list">
        {packs.map((pack) => {
          const valid = pack.valid !== false;
          return <div key={stringValue(pack.sourcePath, stringValue(pack.packId))} className="language-source-row">
            <EntityRow
              leading={<RowIcon tone={valid ? 'neutral' : 'critical'}><FileCog size={18} /></RowIcon>}
              title={stringValue(pack.displayName, stringValue(pack.locale))}
              subtitle={[stringValue(pack.locale), stringValue(pack.version) ? `version ${stringValue(pack.version)}` : '', Number(pack.installedCount) ? `installed ${stringValue(pack.installedCount)}×` : 'not installed'].filter(Boolean).join(' · ')}
              meta={valid ? null : <StatusLabel tone="critical">Has errors</StatusLabel>}
              trailing={<Button size="small" disabled={!valid} onClick={() => void props.runAction({ actionId: 'language.install', body: { sourcePath: stringValue(pack.sourcePath), scope: GLOBAL_SCOPE }, confirm: true, successMessage: 'Language pack installed.' })}>Install</Button>}
            />
            <div className="language-source-technical"><TechnicalDetails items={[
              { label: 'Pack ID', value: null, copy: stringValue(pack.packId) || undefined },
              { label: 'File', value: null, copy: stringValue(pack.relativePath, stringValue(pack.sourcePath)) || undefined }
            ]} /></div>
          </div>;
        })}
      </div> : <EmptyState compact icon={<FileCog size={22} />} title="No packs in the folder" description="Generated packs appear here before they are installed." />}
    </Section>
  );
}

function GeneratePackSection(props: { runAction: RunAction }): ReactElement {
  const [form] = Form.useForm();
  const submit = async (check: boolean) => {
    const values = await form.validateFields();
    await props.runAction({
      actionId: 'language.generate',
      body: { ...values, check, scope: GLOBAL_SCOPE },
      confirm: true,
      successMessage: check ? 'Language pack checked.' : 'Language pack generated.'
    });
  };
  return (
    <Section title="Generate a pack" description="Create a translation pack from the bot's current texts, or check an existing one for missing and outdated texts.">
      <Form layout="vertical" form={form} className="language-generate-form" initialValues={{ locale: 'pt-BR', displayName: 'Portuguese (Brazil)', packId: 'community.pt-br', version: '0.1.0', fallbackLocale: 'pt', placeholderMode: 'todo', obsoleteKeyStrategy: 'keep', install: true, translate: false }}>
        <div className="language-generate-grid">
          <Form.Item name="locale" label="Language code" rules={[{ required: true }]} extra="For example pt-BR"><Input /></Form.Item>
          <Form.Item name="displayName" label="Name"><Input /></Form.Item>
          <Form.Item name="fallbackLocale" label="Fall back to"><Input /></Form.Item>
          <Form.Item name="placeholderMode" label="Texts not translated yet"><Select options={[{ value: 'todo', label: 'Mark them to translate' }, { value: 'source', label: 'Copy the original text' }, { value: 'empty', label: 'Leave empty' }]} /></Form.Item>
          <Form.Item name="obsoleteKeyStrategy" label="Texts the bot no longer uses"><Select options={[{ value: 'keep', label: 'Keep' }, { value: 'file', label: 'Move to a separate file' }, { value: 'prune', label: 'Remove' }]} /></Form.Item>
          <Form.Item name="version" label="Version"><Input /></Form.Item>
          <Form.Item name="packId" label="Pack ID"><Input /></Form.Item>
          <Form.Item name="outDir" label="Folder"><Input placeholder="language-packs/pt-BR" /></Form.Item>
        </div>
        <Space wrap className="language-generate-options">
          <Form.Item name="install" valuePropName="checked" noStyle><Checkbox>Install when done</Checkbox></Form.Item>
          <Form.Item name="translate" valuePropName="checked" noStyle><Checkbox>Translate automatically</Checkbox></Form.Item>
        </Space>
        <Space wrap><Button type="primary" onClick={() => void submit(false)}>Generate</Button><Button onClick={() => void submit(true)}>Check only</Button></Space>
      </Form>
    </Section>
  );
}
