import type { ReactElement } from 'react';
import { Card, Drawer, Space } from 'antd';
import { useState } from 'react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { asArray, asRecord } from '../../components/value';

export function GroupsPage(props: RoutedPageProps): ReactElement {
  const groups = usePageData<Record<string, unknown>>('/api/v1/groups', props.refreshKey, props.onAuthLost);
  const [selected, setSelected] = useState<unknown | null>(null);
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Groups">
        <AsyncBoundary state={groups}>
          {(data) => (
            <ResourceTable
              rows={asArray(data.groups)}
              preferredColumns={['name', 'chatId', 'enrollmentStatus', 'managementMode', 'scopeIds', 'communityName', 'lastSyncedAt']}
              onInspect={setSelected}
            />
          )}
        </AsyncBoundary>
      </Card>
      <Drawer title={String(asRecord(selected).name ?? 'Group')} open={selected !== null} onClose={() => setSelected(null)} width={720}>
        <JsonDeveloperPanel value={selected} defaultOpen />
      </Drawer>
    </Space>
  );
}
