import type { ReactElement, ReactNode } from 'react';
import { Alert, Skeleton } from 'antd';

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
  if (props.state.loading && props.state.data === null) {
    return <Skeleton active paragraph={{ rows: 6 }} />;
  }
  if (props.state.error) {
    return <Alert type="error" showIcon message="Unable to load data" description={props.state.error} />;
  }
  if (props.state.data === null) {
    return <Alert type="info" showIcon message="No data returned" />;
  }
  return <>{props.children(props.state.data)}</>;
}
