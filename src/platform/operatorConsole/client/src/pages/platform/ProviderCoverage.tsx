import { Collapse, Table } from 'antd';
import { usePageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';

interface Rank {
  provider: string;
  publicEntries: number;
  reviewedOperations: number;
  unmappedEntries: number;
  exclusiveReviewed: string[];
}
interface Coverage {
  ranking: Rank[];
  trios: { providers: string[]; covered: number; missing: string[] }[];
}

export function ProviderCoverage(props: RoutedPageProps) {
  const data = usePageData<Coverage>('/api/v1/providers/native-coverage', props.refreshKey, props.onAuthLost);
  return (
    <Collapse
      items={[
        {
          key: 'upstream',
          label: 'Upstream capability comparison',
          children: (
            <AsyncBoundary state={data}>
              {(summary) => (
                <>
                  <Table
                    rowKey="provider"
                    size="small"
                    pagination={false}
                    dataSource={summary.ranking}
                    columns={[
                      { title: 'Provider family', dataIndex: 'provider' },
                      { title: 'Source entries', dataIndex: 'publicEntries' },
                      { title: 'Reviewed operations', dataIndex: 'reviewedOperations' },
                      { title: 'Unmapped entries', dataIndex: 'unmappedEntries' },
                      {
                        title: 'Exclusive reviewed operations',
                        render: (_, s) => s.exclusiveReviewed.join(', ') || '—'
                      }
                    ]}
                  />
                  <Table
                    rowKey={(row) => row.providers.join('/')}
                    size="small"
                    dataSource={summary.trios}
                    pagination={{ pageSize: 5 }}
                    columns={[
                      { title: 'Three linked providers', render: (_, row) => row.providers.join(' + ') },
                      { title: 'Reviewed operations covered', dataIndex: 'covered' },
                      { title: 'Reviewed gaps', render: (_, row) => row.missing.join(', ') || '—' }
                    ]}
                  />
                </>
              )}
            </AsyncBoundary>
          )
        }
      ]}
    />
  );
}
