import type { ReactElement } from 'react';
import { Card, Tabs } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceTable } from '../../components/ResourceTable';
import { asArray, asRecord } from '../../components/value';

export function AccessPage(props: RoutedPageProps): ReactElement {
  const state = usePageData<Record<string, unknown>>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => (
        <Tabs
          items={[
            { key: 'roles', label: 'Roles', children: <Card><ResourceTable rows={asArray(data.roles)} /></Card> },
            { key: 'assignments', label: 'Assignments', children: <Card><ResourceTable rows={asArray(data.assignments)} /></Card> },
            { key: 'overrides', label: 'Overrides', children: <Card><ResourceTable rows={asArray(data.overrides)} /></Card> },
            { key: 'identity', label: 'Raw Inventory', children: <Card><ResourceTable rows={Object.entries(data).map(([key, value]) => ({ key, value: Array.isArray(value) ? `${value.length} rows` : asRecord(value) }))} /></Card> }
          ]}
        />
      )}
    </AsyncBoundary>
  );
}
