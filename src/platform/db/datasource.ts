// The console and each bot have their own pool, alongside DBOS and release
// checks. Prisma's CPU-based default can exhaust the shared Postgres server.
export function runtimeDatasource(raw: string | undefined, fixture: boolean): { datasourceUrl?: string } {
  if (!raw) return {};
  const url = new URL(raw);
  if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', '8');
  if (fixture) {
    const options = [url.searchParams.get('options'), '-c wabp.statistics_origin=fixture'].filter(Boolean).join(' ');
    url.searchParams.set('options', options);
  }
  return { datasourceUrl: url.toString() };
}
