import type { ReactElement } from 'react';
import type { RoutedPageProps } from '../../app/routes';
import { usePageData } from '../../app/hooks';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { QuickActions } from '../../pages/developer/QuickActions';

export function ResourcePage(props: RoutedPageProps): ReactElement {
  const state = usePageData<unknown>(props.page.apiPath, props.refreshKey, props.onAuthLost);
  return (
    <div className="m-page">
      <QuickActions actions={props.actions} />
      <AsyncBoundary state={state}>{(data) => <ResourceView value={data} />}</AsyncBoundary>
    </div>
  );
}
