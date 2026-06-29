import type { ReactElement } from 'react';
import { Card, Col, Drawer, Row, Space, Tree } from 'antd';
import { useState } from 'react';
import type { DataNode } from 'antd/es/tree';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { asArray, asRecord, stringValue } from '../../components/value';

export function ScopesPage(props: RoutedPageProps): ReactElement {
  const scopes = usePageData<unknown[]>('/api/v1/scopes', props.refreshKey, props.onAuthLost);
  const tree = usePageData<Record<string, unknown>>('/api/v1/scopes/tree', props.refreshKey, props.onAuthLost);
  const [selected, setSelected] = useState<unknown | null>(null);
  return (
    <Row gutter={[16, 16]}>
      <Col xs={24} xl={8}>
        <Card title="Scope Tree">
          <AsyncBoundary state={tree}>
            {(data) => <Tree treeData={asArray(data.roots).map(scopeNode)} defaultExpandAll />}
          </AsyncBoundary>
        </Card>
      </Col>
      <Col xs={24} xl={16}>
        <Card title="Scopes">
          <AsyncBoundary state={scopes}>
            {(data) => (
              <ResourceTable
                rows={data}
                preferredColumns={['id', 'kind', 'name', 'parentId', 'botProfileId', 'createdAt']}
                onInspect={setSelected}
              />
            )}
          </AsyncBoundary>
        </Card>
      </Col>
      <Drawer title={String(asRecord(selected).name ?? asRecord(selected).id ?? 'Scope')} open={selected !== null} onClose={() => setSelected(null)} width={720}>
        <Space direction="vertical" className="full-width">
          <JsonDeveloperPanel value={selected} defaultOpen />
        </Space>
      </Drawer>
    </Row>
  );
}

function scopeNode(value: unknown): DataNode {
  const record = asRecord(value);
  return {
    key: stringValue(record.id, Math.random().toString(36)),
    title: stringValue(record.name ?? record.id, 'Scope'),
    children: asArray(record.children).map(scopeNode)
  };
}
