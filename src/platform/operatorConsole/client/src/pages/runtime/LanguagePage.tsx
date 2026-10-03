import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, Button, Card, Checkbox, Form, Input, Select, Space, Typography } from 'antd';
import { Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { asArray, asRecord, stringValue, type JsonRecord } from '../../components/value';
import { withQueryParams } from '../../api/client';

export function LanguagePage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const panel = useOptionalPageData<JsonRecord>(runtimeBindingId ? withQueryParams('/api/v1/language-packs/control-panel', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const actions = useOperatorActionRunner(panel.reload, runtimeBindingId);
  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to manage language packs and preferences." />;
  }
  return (
    <>
      <AsyncBoundary state={panel}>
        {(data) => (
          <Space direction="vertical" size="large" className="full-width">
            <PlatformLanguageCard data={data} runAction={actions.runAction} />
            <LanguageGenerateCard runAction={actions.runAction} />
            <div className="page-grid two-column">
              <SourcePacksCard data={data} runAction={actions.runAction} />
              <InstalledPacksCard data={data} runAction={actions.runAction} />
            </div>
            <Card title="Locale Preferences"><ResourceList rows={asArray(data.preferences)} /></Card>
          </Space>
        )}
      </AsyncBoundary>
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

function PlatformLanguageCard(props: { data: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const preferences = asArray(props.data.preferences).map(asRecord);
  const defaultLocale = stringValue(props.data.defaultLocale, 'en');
  const globalPreference = preferences.find((preference) => preference.subjectKind === 'GLOBAL' && preference.subjectId === 'global');
  const currentLocale = stringValue(globalPreference?.locale, defaultLocale);
  const choices = languageLocaleChoices(props.data, currentLocale);
  return (
    <Card title="Platform Language">
      <Space direction="vertical" size="middle" className="full-width">
        <Space wrap>
          <StatusTag value={`default ${defaultLocale}`} />
          <StatusTag value={`platform ${currentLocale}`} />
          <StatusTag value={`${asArray(props.data.installedLocales).length} installed locales`} />
        </Space>
        <Select
          value={currentLocale}
          style={{ minWidth: 280 }}
          options={choices.map((locale) => ({ value: locale, label: languageLocaleLabel(props.data, locale) }))}
          onChange={(locale) => void props.runAction({
            actionId: 'language.set',
            body: { subjectKind: 'GLOBAL', subjectId: 'global', locale },
            confirm: true,
            successMessage: 'Platform language updated.'
          })}
        />
      </Space>
    </Card>
  );
}

function LanguageGenerateCard(props: { runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [form] = Form.useForm();
  const submit = async (check: boolean) => {
    const values = await form.validateFields();
    await props.runAction({
      actionId: 'language.generate',
      body: {
        ...values,
        check,
        scope: { kind: 'GLOBAL', subjectId: 'global' }
      },
      confirm: true,
      successMessage: check ? 'Language pack checked.' : 'Language pack generated.'
    });
  };
  return (
    <Card title="Generate Pack">
      <Form layout="vertical" form={form} initialValues={{ locale: 'pt-BR', displayName: 'Portuguese (Brazil)', packId: 'community.pt-br', version: '0.1.0', fallbackLocale: 'pt', placeholderMode: 'todo', obsoleteKeyStrategy: 'keep', install: true, translate: false }}>
        <div className="page-grid two-column">
          <Form.Item name="locale" label="Locale" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="displayName" label="Display name"><Input /></Form.Item>
          <Form.Item name="packId" label="Pack ID"><Input /></Form.Item>
          <Form.Item name="version" label="Version"><Input /></Form.Item>
          <Form.Item name="fallbackLocale" label="Fallback locale"><Input /></Form.Item>
          <Form.Item name="outDir" label="Output directory"><Input placeholder="language-packs/pt-BR" /></Form.Item>
          <Form.Item name="placeholderMode" label="Missing keys"><Select options={[{ value: 'empty', label: 'Empty' }, { value: 'todo', label: 'TODO' }, { value: 'source', label: 'Source text' }]} /></Form.Item>
          <Form.Item name="obsoleteKeyStrategy" label="Obsolete keys"><Select options={[{ value: 'keep', label: 'Keep' }, { value: 'file', label: 'Move to file' }, { value: 'prune', label: 'Prune' }]} /></Form.Item>
        </div>
        <Space wrap>
          <Form.Item name="install" valuePropName="checked"><Checkbox>Install after generate</Checkbox></Form.Item>
          <Form.Item name="translate" valuePropName="checked"><Checkbox>Machine translate</Checkbox></Form.Item>
        </Space>
        <Space wrap><Button type="primary" onClick={() => void submit(false)}>Generate</Button><Button onClick={() => void submit(true)}>Check</Button></Space>
      </Form>
    </Card>
  );
}

function SourcePacksCard(props: { data: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  return (
    <Card title="Source Packs">
      <ResourceList
        rows={asArray(props.data.sourcePacks)}
        preferredColumns={['displayName', 'locale', 'packId', 'version', 'valid', 'relativePath', 'installedCount']}
        actions={(row) => {
          const pack = asRecord(row);
          return <Button size="small" disabled={pack.valid === false} onClick={() => void props.runAction({ actionId: 'language.install', body: { sourcePath: stringValue(pack.sourcePath), scope: { kind: 'GLOBAL', subjectId: 'global' } }, confirm: true, successMessage: 'Language pack installed.' })}>Install Platform</Button>;
        }}
      />
    </Card>
  );
}

function InstalledPacksCard(props: { data: JsonRecord; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const run = (actionId: string, pack: JsonRecord, successMessage: string) => props.runAction({
    actionId,
    body: { locale: stringValue(pack.locale), scope: { kind: stringValue(pack.scopeKind, 'GLOBAL'), subjectId: stringValue(pack.scopeId, 'global') } },
    confirm: actionId === 'language.uninstall',
    successMessage
  });
  return (
    <Card title="Installed Packs">
      <ResourceList
        rows={asArray(props.data.installedPacks)}
        preferredColumns={['displayName', 'locale', 'scopeKind', 'scopeId', 'packId', 'version', 'enabled', 'refreshConflictCount']}
        actions={(row) => {
          const pack = asRecord(row);
          return (
            <Space size={4}>
              <Button size="small" onClick={() => void run(pack.enabled ? 'language.disable' : 'language.enable', pack, pack.enabled ? 'Language pack disabled.' : 'Language pack enabled.')}>{pack.enabled ? 'Disable' : 'Enable'}</Button>
              <Button size="small" onClick={() => void props.runAction({ actionId: 'language.set', body: { subjectKind: 'GLOBAL', subjectId: 'global', locale: stringValue(pack.locale) }, confirm: true, successMessage: 'Platform language updated.' })}>Set Global</Button>
              <Button size="small" danger icon={<Trash2 size={15} />} onClick={() => void run('language.uninstall', pack, 'Language pack deleted.')}>Delete</Button>
            </Space>
          );
        }}
      />
      {!asArray(props.data.installedPacks).length ? <Typography.Text type="secondary">No installed packs.</Typography.Text> : null}
    </Card>
  );
}

function languageLocaleChoices(data: JsonRecord, selectedLocale = ''): string[] {
  return [...new Set([...asArray(data.installedLocales).map(String), selectedLocale, stringValue(data.defaultLocale)].filter(Boolean))];
}

function languageLocaleLabel(data: JsonRecord, locale: string): string {
  const pack = asArray(data.installedPacks).map(asRecord).find((candidate) => candidate.locale === locale);
  return stringValue(pack?.displayName ?? locale);
}
