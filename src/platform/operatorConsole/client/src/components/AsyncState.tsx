import { ActionIcon } from './ActionIcon';
import type { ReactElement, ReactNode } from 'react';
import { Alert, Button, Skeleton } from '#ui';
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
    return <Skeleton paragraph={{ rows: 6 }} />;
  }
  if (view === 'error') {
    return <Alert tone="error" withIcon title="Unable to load data" detail={props.state.error} />;
  }
  if (view === 'empty') {
    return <Alert tone="info" withIcon title="No data returned" />;
  }
  const data = props.state.data;
  if (data === null) {
    return <Alert tone="info" withIcon title="No data returned" />;
  }
  if (view === 'stale') {
    return (
      <>
        <Alert
          tone="warning"
          withIcon
          title="Using last loaded data"
          detail={props.state.error}
          action={<Button size="small" icon={<ActionIcon name="refresh" />} onClick={props.state.reload}>Retry</Button>}
          style={{ marginBottom: 12 }}
        />
        {props.children(data)}
      </>
    );
  }
  return <>{props.children(data)}</>;
}
