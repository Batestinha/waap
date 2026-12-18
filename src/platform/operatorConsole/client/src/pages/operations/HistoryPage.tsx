import type { ReactElement } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { PageViewSelector } from '../../components/PageViewSelector';
import { ActivityPage } from './ActivityPage';
import { StatisticsPage } from './StatisticsPage';

/** What happened: the events themselves, or their counts over time. Each view keeps its own filters. */
export function HistoryPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'statistics' ? 'statistics' : 'activity';
  return <>
    <PageViewSelector label="History view" value={view} onChange={next => setParams({ view: next })}
      options={[{ value: 'activity', label: 'Activity' }, { value: 'statistics', label: 'Statistics' }]} />
    {view === 'statistics' ? <StatisticsPage {...props} /> : <ActivityPage {...props} />}
  </>;
}
