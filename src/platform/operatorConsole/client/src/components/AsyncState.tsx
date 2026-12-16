import { ActionIcon } from './ActionIcon';
import type { ReactElement, ReactNode } from 'react';
import { Alert, Button, Skeleton } from '@m3/ui';
import { asyncStateView } from './asyncStateModel';

export interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: string;
  reload: () => void;
}

export function AsyncBoundary<T>(props: {
  state: AsyncState<T>;
  children: (data: T) => ReactNode;
}): ReactElement {
  const view = asyncStateView(props.state);
  if (view === 'loading') {
    return <Skeleton active paragraph={{ rows: 6 }} />;
  }
  if (view === 'error') {
    return <Alert type="error" showIcon message="Unable to load data" description={props.state.error} />;
  }
  if (view === 'empty') {
    return <Alert type="info" showIcon message="No data returned" />;
  }
  const data = props.state.data;
  if (data === null) {
    return <Alert type="info" showIcon message="No data returned" />;
  }
  if (view === 'stale') {
    return (
      <>
        <Alert
          type="warning"
          showIcon
          message="Using last loaded data"
          description={props.state.error}
          action={<Button size="small" icon={<ActionIcon name="refresh" />} onClick={props.state.reload}>Retry</Button>}
          style={{ marginBottom: 12 }}
        />
        {props.children(data)}
      </>
    );
  }
  return <>{props.children(data)}</>;
}
