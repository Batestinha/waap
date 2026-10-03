import { describe, expect, it } from 'vitest';
import { asyncStateView } from '../src/platform/operatorConsole/client/src/components/asyncStateModel';

describe('operator console async state view model', () => {
  it('shows a loading state only before data exists', () => {
    expect(asyncStateView({ data: null, loading: true, error: '' })).toBe('loading');
    expect(asyncStateView({ data: { value: 1 }, loading: true, error: '' })).toBe('ready');
  });

  it('blocks on errors only before data exists', () => {
    expect(asyncStateView({ data: null, loading: false, error: 'NetworkError' })).toBe('error');
    expect(asyncStateView({ data: { value: 1 }, loading: false, error: 'NetworkError' })).toBe('stale');
  });

  it('distinguishes empty and ready states', () => {
    expect(asyncStateView({ data: null, loading: false, error: '' })).toBe('empty');
    expect(asyncStateView({ data: { value: 1 }, loading: false, error: '' })).toBe('ready');
  });
});
