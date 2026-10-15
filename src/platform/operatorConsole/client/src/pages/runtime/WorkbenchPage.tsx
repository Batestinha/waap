import type { ReactElement } from 'react';
import { PluginSettingsWorkspace } from './PluginSettingsWorkspace';
import { Alert, Card, Space } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { ResourceView } from '../../components/ResourceView';
import { asArray, asRecord } from '../../components/value';
import { QuickActions } from '../../pages/developer/QuickActions';

type WorkbenchSection = WorkbenchResourceSection | WorkbenchListSection;

interface WorkbenchResourceSection {
  kind: 'resource';
  title?: string | undefined;
  valuePath?: string | undefined;
}

interface WorkbenchListSection {
  kind: 'list';
  title?: string | undefined;
  valuePath?: string | undefined;
  preferredColumns?: string[] | undefined;
  hiddenColumns?: string[] | undefined;
}

interface WorkbenchOptions {
  sections: WorkbenchSection[];
}

export function WorkbenchPage(props: RoutedPageProps): ReactElement {
  if (Array.isArray(asRecord(props.page.rendererOptions).settingsSections)) return <PluginSettingsWorkspace {...props} />;
  return <ResourceWorkbenchPage {...props} />;
}

function ResourceWorkbenchPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const pagePath = requiresRuntime && !runtimeBindingId
    ? null
    : withQueryParams(props.page.apiPath, { runtimeBindingId });
  const state = useOptionalPageData<unknown>(pagePath, props.refreshKey, props.onAuthLost);
  const options = workbenchOptions(props.page.rendererOptions, props.page.title);

  return (
    <Space direction="vertical" size="large" className="full-width">
      <QuickActions actions={props.actions} />
      {requiresRuntime && !runtimeBindingId ? (
        <Alert type="info" showIcon message="Select a bot in the header to inspect this page." />
      ) : (
        <AsyncBoundary state={state}>
          {(data) => (
            <>
              {options.sections.map((section, index) => renderSection(section, data, index, props.page.title))}
            </>
          )}
        </AsyncBoundary>
      )}
    </Space>
  );
}

function renderSection(section: WorkbenchSection, data: unknown, index: number, pageTitle: string): ReactElement {
  const title = section.title ?? (index === 0 ? pageTitle : undefined);
  const value = valueAt(data, section.valuePath);
  if (section.kind === 'list') {
    const rows = asArray(value);
    return (
      <Card key={`${section.kind}-${section.valuePath ?? index}`} {...(title ? { title } : {})}>
        <ResourceList
          rows={rows}
          {...(section.preferredColumns ? { preferredColumns: section.preferredColumns } : {})}
          {...(section.hiddenColumns ? { hiddenColumns: section.hiddenColumns } : {})}
        />
      </Card>
    );
  }
  return (
    <Card key={`${section.kind}-${section.valuePath ?? index}`} {...(title ? { title } : {})}>
      <ResourceView value={value} />
    </Card>
  );
}

function workbenchOptions(value: unknown, pageTitle: string): WorkbenchOptions {
  const record = asRecord(value);
  const sections = asArray(record.sections)
    .map(parseSection)
    .filter((section): section is WorkbenchSection => Boolean(section));
  return {
    sections: sections.length ? sections : [{ kind: 'resource', title: pageTitle }]
  };
}

function parseSection(value: unknown): WorkbenchSection | null {
  const record = asRecord(value);
  const kind = record.kind === 'table' || record.kind === 'list'
    ? 'list'
    : record.kind === 'resource'
      ? 'resource'
      : '';
  if (!kind) {
    return null;
  }
  const base = {
    title: typeof record.title === 'string' && record.title.trim() ? record.title : undefined,
    valuePath: typeof record.valuePath === 'string' && record.valuePath.trim() ? record.valuePath : undefined
  };
  if (kind === 'list') {
    return {
      kind,
      ...base,
      preferredColumns: stringArray(record.preferredColumns),
      hiddenColumns: stringArray(record.hiddenColumns)
    };
  }
  return { kind, ...base };
}

function valueAt(value: unknown, path: string | undefined): unknown {
  if (!path) {
    return value;
  }
  return path.split('.').filter(Boolean).reduce<unknown>((current, segment) => {
    const record = asRecord(current);
    return record[segment];
  }, value);
}

function stringArray(value: unknown): string[] | undefined {
  const strings = asArray(value).filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  return strings.length ? strings : undefined;
}
