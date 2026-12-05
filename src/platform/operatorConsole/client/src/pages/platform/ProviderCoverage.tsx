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
  retained: {
    providers: string[];
    upstreamCovered: number;
    reviewedUniverse: number;
    uniqueSourceNames: number;
    remainingSourceGaps: string[];
    ports: Record<string, { control: string; provider: string; evidence: string; method: string }>;
  };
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
                  <p>
                    {summary.retained.providers.join(' + ')} cover {summary.retained.upstreamCovered} of{' '}
                    {summary.retained.reviewedUniverse} reviewed operations in the pinned upstream sources.
                    The inventory includes {summary.retained.uniqueSourceNames} distinct source names.
                  </p>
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
                    title={() => 'Account operations implemented in WABP’s retained socket provider'}
                    rowKey="operation"
                    size="small"
                    pagination={false}
                    dataSource={Object.entries(summary.retained.ports).map(([operation, port]) => ({
                      operation,
                      ...port
                    }))}
                    columns={[
                      { title: 'Ported operation', dataIndex: 'operation' },
                      { title: 'Operator control', dataIndex: 'control' },
                      { title: 'Socket method', dataIndex: 'method' },
                      { title: 'Evidence', dataIndex: 'evidence' }
                    ]}
                  />
                  <p>
                    {summary.retained.remainingSourceGaps.length
                      ? 'The retained providers still lack ' +
                        summary.retained.remainingSourceGaps.join(', ') +
                        '.'
                      : 'The retained providers cover the reviewed source set.'}{' '}
                    Upstream coverage counts include unverified operations.
                  </p>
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
