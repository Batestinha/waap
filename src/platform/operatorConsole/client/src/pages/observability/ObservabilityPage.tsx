import type { ReactElement } from 'react';
import { Alert, App, Button, Card, Tabs } from 'antd';
import { RefreshCw, Search } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { ResourceView } from '../../components/ResourceView';
import { asRecord } from '../../components/value';
import { errorMessage, runOperatorAction, withQueryParams } from '../../api/client';

export function ObservabilityPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const audit = useOptionalPageData<unknown[]>(runtimeBindingId ? '/api/v1/audit' : null, props.refreshKey, props.onAuthLost);
  const outbox = useOptionalPageData<unknown[]>(runtimeBindingId ? withQueryParams('/api/v1/outbox', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const { message, modal } = App.useApp();

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to inspect runtime operations." />;
  }

  return (
    <Tabs
      items={[
        {
          key: 'audit',
          label: 'Audit',
          children: (
            <Card title="Recent Audit Events">
              <AsyncBoundary state={audit}>{(data) => <ResourceList rows={data} />}</AsyncBoundary>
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
                  <ResourceList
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
                                const result = await runOperatorAction('outbox.show', { id, runtimeBindingId });
                                modal.info({ title: 'Outbox Message', width: 760, content: <ResourceView value={result} /> });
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
                                await runOperatorAction('outbox.retry', { id, confirm: true, runtimeBindingId });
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
