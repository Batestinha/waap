import { describe, expect, it } from 'vitest';
import { runtimeDatasource } from '../src/platform/db/datasource';

describe('runtime database pool', () => {
  it('bounds the default while retaining the configured schema and credentials', () => {
    const raw = 'postgresql://bot:p%40ss@db/app?schema=waap';
    expect(runtimeDatasource(raw, false)).toEqual({ datasourceUrl: raw + '&connection_limit=8' });
  });
  it('splits the pool for replaceable workers without overriding explicit limits', () => {
    expect(runtimeDatasource('postgresql://db/app', false, true).datasourceUrl).toContain('connection_limit=4');
    expect(runtimeDatasource('postgresql://db/app?connection_limit=2', false, true).datasourceUrl)
      .toBe('postgresql://db/app?connection_limit=2');
  });
  it('keeps explicit operator limits and appends the fixture tag', () => {
    const result = runtimeDatasource('postgresql://db/app?connection_limit=3&options=-c%20a=b', true);
    const params = new URL(result.datasourceUrl!).searchParams;
    expect(params.getAll('connection_limit')).toEqual(['3']);
    expect(params.get('options')).toBe('-c a=b -c wabp.statistics_origin=fixture');
  });
  it('leaves fallback resolution to Prisma', () => {
    expect(runtimeDatasource(undefined, false)).toEqual({});
  });
});
