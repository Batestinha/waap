import type { ReactElement } from 'react';
import { Alert, Button, Checkbox, Form, Input, Select, Space } from 'antd';
import { FileCog, PackageCheck, Trash2 } from 'lucide-react';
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

const revisionErrors: Record<string, string> = {
  no_qualified_model: 'No model is qualified for this language pair.',
  budget: 'AI account or installation budget reached.',
  local_only: 'This Bot Profile requires a qualified local model.',
  invalid_output: 'The model returned an invalid translation.',
  account_unavailable: 'The eligible AI accounts are unavailable.',
  source_or_revision_changed: 'The source pack or revision could not be prepared.'
};

export function LanguagePage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const mode = stringValue(asRecord(props.page.rendererOptions).mode) === 'tools' ? 'tools' : 'settings';
  const panel = useOptionalPageData<JsonRecord>(runtimeBindingId ? withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(panel.reload, runtimeBindingId);
  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Choose a bot at the top of the page to manage its language." />;
  }
  return (
    <>
      <AsyncBoundary state={panel}>
        {(data) => mode === 'tools'
          ? <div className="m-page m-page-narrow language-page">
              <GeneratePackSection account={props.runtimeContext.state?.bots.find(bot => bot.runtimeBindingId === runtimeBindingId)?.label ?? 'selected account'} runAction={actions.runAction} />
              <SourcePacksSection data={data} runAction={actions.runAction} />
              <InstalledPacksSection data={data} runAction={actions.runAction} />
            </div>
          : <div className="m-page m-page-narrow language-page">
              <DefaultLanguageSection data={data} runAction={actions.runAction} />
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
    <SettingsSection title="Sender fallback" description="Used for this account when no person, group or Bot Profile language applies.">
      <SettingRow label="Default language" help={`Built in: ${localeLabel(props.data, builtIn)}. Install more languages under Installation → Language packs.`}>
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

export function ConversationLanguage(props: {
  runtimeBindingId: string; subjectKind: 'GROUP' | 'IDENTITY'; subjectId: string; name: string; refreshKey: number; onAuthLost: () => void;
}): ReactElement {
  const panel = useOptionalPageData<JsonRecord>(withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId: props.runtimeBindingId }), props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(panel.reload, props.runtimeBindingId);
  return <><AsyncBoundary state={panel}>{data => {
    const current = asArray(data.preferences).map(asRecord).find(row => row.subjectKind === props.subjectKind && row.subjectId === props.subjectId);
    return <SettingRow label={'Language for ' + props.name}>
      <Select aria-label="Conversation language" placeholder="Uses inherited language" value={current ? stringValue(current.locale) : undefined}
        options={localeChoices(data, stringValue(current?.locale)).map(locale => ({ value: locale, label: localeLabel(data, locale) }))}
        onChange={locale => void actions.runAction({ actionId: 'language.set', body: { subjectKind: props.subjectKind, subjectId: props.subjectId, locale },
          confirm: true, confirmTitle: 'Set the language for ' + props.name + '?', successMessage: 'Conversation language saved.' })} />
    </SettingRow>;
  }}</AsyncBoundary><ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} /></>;
}

function InstalledPacksSection(props: { data: JsonRecord; runAction: RunAction }): ReactElement {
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
      description="Language packs installed for the selected account."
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
            subtitle={[stringValue(pack.locale), stringValue(pack.version) ? `version ${stringValue(pack.version)}` : '', stringValue(pack.scopeKind, 'GLOBAL') === 'GLOBAL' ? 'account-wide' : 'Bot Profile ' + stringValue(pack.scopeId),
              Number(pack.refreshConflictCount) ? `${stringValue(pack.refreshConflictCount)} conflicts to review` : ''].filter(Boolean).join(' · ')}
            meta={<StatusLabel tone={enabled ? 'ok' : 'neutral'}>{enabled ? 'On' : 'Off'}</StatusLabel>}
            trailing={<Space size={4} wrap>
              <Button size="small" onClick={() => void run(enabled ? 'language.disable' : 'language.enable', pack, enabled ? 'Language turned off.' : 'Language turned on.')}>{enabled ? 'Turn off' : 'Turn on'}</Button>
              <Button size="small" danger icon={<Trash2 size={14} />} aria-label="Delete language pack" onClick={() => void run('language.uninstall', pack, 'Language pack deleted.')} />
            </Space>}
          />
            {revisions.length > 0 && <details><summary>Translation revisions</summary>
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
            {asArray(pack.refreshConflictsJson).length > 0 && <details><summary>Wording conflicts</summary><ul>
              {asArray(pack.refreshConflictsJson).map(asRecord).map(conflict => <li key={JSON.stringify([conflict.namespace, conflict.key])}>{stringValue(conflict.key)} · {stringValue(conflict.reason)}</li>)}
            </ul></details>}
          </div>;
        })}
      </div> : <EmptyState compact icon={<PackageCheck size={22} />} title="Only the built-in language" description="Generate or install a pack under Installation → Language packs." />}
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

function GeneratePackSection(props: { account: string; runAction: RunAction }): ReactElement {
  const [form] = Form.useForm();
  const install = Form.useWatch('install', form);
  const submit = async (check: boolean) => {
    const values = await form.validateFields();
    await props.runAction({
      actionId: 'language.generate',
      body: { ...values, check, install: !check && values.install, scope: GLOBAL_SCOPE },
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
        <Space wrap><Button type="primary" onClick={() => void submit(false)}>{install ? 'Generate and install' : 'Generate'} · {props.account}</Button><Button onClick={() => void submit(true)}>Check only</Button></Space>
      </Form>
    </Section>
  );
}
