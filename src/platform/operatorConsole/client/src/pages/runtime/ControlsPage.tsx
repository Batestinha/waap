import type { ReactElement } from 'react';
import { App, Card, Space } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { SchemaForm } from '../../components/SchemaForm';
import type { ControlValueResponse } from '../../types';

const CONTROL_PAGE_FILTERS: Record<string, (control: ControlValueResponse) => boolean> = {
  'operator-console-settings': (control) =>
    control.descriptor.section === 'Operator Console Settings' ||
    control.descriptor.id === 'botSetting.operatorConsole.startOnBoot',
  'secret-resolution': (control) => control.descriptor.section === 'Secret Resolution',
  'app-bootstrap': (control) => control.descriptor.section === 'App Bootstrap',
  'database-settings': (control) => control.descriptor.section === 'Database Settings',
  'platform-language': (control) => control.descriptor.domain === 'language',
  'chat-archive': (control) => control.descriptor.domain === 'chat-archive',
  'plugin-management': (control) => control.descriptor.domain === 'plugins'
};

export function ControlsPage(props: RoutedPageProps): ReactElement {
  const { message } = App.useApp();
  const state = usePageData<{ controls: ControlValueResponse[] }>('/api/v1/operator-console/controls', props.refreshKey, props.onAuthLost);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title={props.page.title}>
        <AsyncBoundary state={state}>
          {(data) => (
            <SchemaForm
              controls={data.controls.filter(CONTROL_PAGE_FILTERS[props.page.id] ?? (() => true))}
              onChanged={state.reload}
              onMessage={(type, content) => void message[type](content)}
            />
          )}
        </AsyncBoundary>
      </Card>
    </Space>
  );
}
