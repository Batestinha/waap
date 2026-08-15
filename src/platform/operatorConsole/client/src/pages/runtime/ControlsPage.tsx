import type { ReactElement } from 'react';
import { Alert, App, Card, Space } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import type { ControlValueResponse, OperatorConsoleControlFilter } from '../../types';
import { withQueryParams } from '../../api/client';

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const { message } = App.useApp();
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const requiresRuntime = props.page.runtimeContext === 'single-required';
  const controlsPath = requiresRuntime && !runtimeBindingId
    ? null
    : withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId });
  const state = useOptionalPageData<{ controls: ControlValueResponse[] }>(controlsPath, props.refreshKey, props.onAuthLost);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title={props.page.title}>
        {requiresRuntime && !runtimeBindingId ? (
          <Alert type="info" showIcon message="Select a bot in the header to edit these settings." />
        ) : (
          <AsyncBoundary state={state}>
            {(data) => (
              <SchemaForm
                controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
                {...(runtimeBindingId ? { runtimeBindingId } : {})}
                onChanged={() => undefined}
                onMessage={(type, content) => void message[type](content)}
              />
            )}
          </AsyncBoundary>
        )}
      </Card>
    </Space>
  );
}

function controlMatchesFilter(control: ControlValueResponse, filter: OperatorConsoleControlFilter | undefined): boolean {
  if (!filter) {
    return true;
  }
  return Boolean(
    filter.ids?.includes(control.descriptor.id) ||
    filter.sections?.includes(control.descriptor.section) ||
    filter.domains?.includes(control.descriptor.domain)
  );
}
