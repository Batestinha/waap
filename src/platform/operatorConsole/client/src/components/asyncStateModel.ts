export interface AsyncStateSnapshot<T> {
  data: T | null;
  loading: boolean;
  error: string;
}

export type AsyncStateView = 'loading' | 'error' | 'empty' | 'stale' | 'ready';

export function asyncStateView<T>(state: AsyncStateSnapshot<T>): AsyncStateView {
  if (state.loading && state.data === null) {
    return 'loading';
  }
  if (state.error && state.data === null) {
    return 'error';
  }
  if (state.data === null) {
    return 'empty';
  }
  if (state.error) {
    return 'stale';
  }
  return 'ready';
}
