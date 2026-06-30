import type { ReactElement } from 'react';
import { Card, Col, Row, Statistic, Typography } from 'antd';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { asRecord, numberValue } from '../../components/value';

export function HomePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<Record<string, unknown>>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const bots = asRecord(data.bots);
        const profiles = asRecord(data.profiles);
        const groups = asRecord(data.groups);
        const plugins = asRecord(data.plugins);
        const outbox = asRecord(data.outbox);
        return (
          <div className="page-stack">
            <Row gutter={[16, 16]}>
              <Col xs={24} sm={12} lg={6}>
                <MetricCard title="Bots Running" value={numberValue(bots.running)} detail={`${numberValue(bots.total)} bot accounts, ${numberValue(profiles.total)} profile bindings`} />
              </Col>
              <Col xs={24} sm={12} lg={6}>
                <Card><Statistic title="Groups" value={numberValue(groups.total)} /></Card>
              </Col>
              <Col xs={24} sm={12} lg={6}>
                <MetricCard
                  title="Installed Plugins"
                  value={numberValue(plugins.installed)}
                  detail={`${numberValue(plugins.enabledInstances)} enabled scope instances, ${numberValue(plugins.installationRows ?? plugins.installed)} install rows`}
                />
              </Col>
              <Col xs={24} sm={12} lg={6}>
                <Card><Statistic title="Recent Audit" value={numberValue(data.recentAuditCount)} /></Card>
              </Col>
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
