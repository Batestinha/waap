import type { ReactElement } from 'react';
import { Card, Col, Row, Statistic, Typography } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { asArray, asRecord, numberValue, stringValue } from '../../components/value';

export function HomePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<Record<string, unknown>>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const metrics = asArray(data.metrics).map(asRecord);
        const outbox = asRecord(data.outbox);
        return (
          <div className="page-stack">
            <Row gutter={[16, 16]}>
              {metrics.map((metric, index) => (
                <Col xs={24} sm={12} lg={6} key={stringValue(metric.id, `metric-${index}`)}>
                  <MetricCard title={stringValue(metric.label)} value={numberValue(metric.value)} detail={metric.detail === undefined ? undefined : stringValue(metric.detail)} />
                </Col>
              ))}
            </Row>
            <Card title="Outbox">
              <ResourceView value={outbox} />
            </Card>
            <Card title="Health Snapshot">
              <Typography.Text type="secondary">Generated {String(data.generatedAt ?? '')}</Typography.Text>
              <ResourceView value={data} />
            </Card>
          </div>
        );
      }}
    </AsyncBoundary>
  );
}

function MetricCard(props: { title: string; value: number; detail?: string | undefined }): ReactElement {
  return (
    <Card>
      <Statistic title={props.title} value={props.value} />
      {props.detail ? <Typography.Text type="secondary">{props.detail}</Typography.Text> : null}
    </Card>
  );
}
