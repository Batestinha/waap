import type { ReactElement } from 'react';
import { Card, Space } from '@m3/ui';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { QuickActions } from '../../pages/developer/QuickActions';

export function ResourcePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<unknown>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <QuickActions actions={props.actions} />
      <Card title={props.page.title}>
        <AsyncBoundary state={state}>{(data) => <ResourceView value={data} />}</AsyncBoundary>
      </Card>
    </Space>
  );
}
