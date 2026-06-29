import type { ReactElement } from 'react';
import { App, Button, Card, Tabs } from 'antd';
import { RefreshCw, Search } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { JsonDeveloperPanel } from '../../components/JsonDeveloperPanel';
import { ResourceTable } from '../../components/ResourceTable';
import { asRecord } from '../../components/value';
import { errorMessage, runOperatorAction } from '../../api/client';

export function ObservabilityPage(props: RoutedPageProps): ReactElement {
  const audit = usePageData<unknown[]>('/api/v1/audit', props.refreshKey, props.onAuthLost);
  const outbox = usePageData<unknown[]>('/api/v1/outbox', props.refreshKey, props.onAuthLost);
  const { message, modal } = App.useApp();

  return (
    <Tabs
      items={[
        {
          key: 'audit',
          label: 'Audit',
          children: (
            <Card title="Recent Audit Events">
              <AsyncBoundary state={audit}>{(data) => <ResourceTable rows={data} />}</AsyncBoundary>
            </Card>
          )
        },
        {
          key: 'outbox',
          label: 'Outbox',
          children: (
            <Card title="Outbox">
              <AsyncBoundary state={outbox}>
                {(data) => (
                  <ResourceTable
                    rows={data}
                    actions={(row) => {
                      const id = String(asRecord(row).id ?? '');
                      return (
                        <>
                          <Button
                            size="small"
                            type="text"
                            icon={<Search size={15} />}
                            onClick={async () => {
                              try {
                                const result = await runOperatorAction('outbox.show', { id });
                                modal.info({ title: 'Outbox Message', width: 760, content: <JsonDeveloperPanel value={result} defaultOpen /> });
                              } catch (error) {
                                message.error(errorMessage(error));
                              }
                            }}
                          />
                          <Button
                            size="small"
                            type="text"
                            icon={<RefreshCw size={15} />}
                            onClick={async () => {
                              try {
                                await runOperatorAction('outbox.retry', { id, confirm: true });
                                message.success('Outbox message queued for retry.');
                                outbox.reload();
                              } catch (error) {
                                message.error(errorMessage(error));
                              }
                            }}
                          />
                        </>
                      );
                    }}
                  />
                )}
              </AsyncBoundary>
            </Card>
          )
        }
      ]}
    />
  );
}
