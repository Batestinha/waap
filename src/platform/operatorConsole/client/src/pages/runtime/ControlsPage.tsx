import type { ReactElement } from 'react';
import { App, Card, Space } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import type { ControlValueResponse, OperatorConsoleControlFilter } from '../../types';

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const { message } = App.useApp();
  const state = usePageData<{ controls: ControlValueResponse[] }>('/api/v1/operator-console/controls', props.refreshKey, props.onAuthLost);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title={props.page.title}>
        <AsyncBoundary state={state}>
          {(data) => (
            <SchemaForm
              controls={data.controls.filter((control) => controlMatchesFilter(control, props.page.controlFilter))}
              onChanged={state.reload}
              onMessage={(type, content) => void message[type](content)}
            />
          )}
        </AsyncBoundary>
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
