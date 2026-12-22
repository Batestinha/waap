// The console and each bot have their own pool, alongside DBOS and release
// checks. Prisma's CPU-based default can exhaust the shared Postgres server.
export function runtimeDatasource(raw: string | undefined, fixture: boolean, supervised = false): { datasourceUrl?: string } {
  if (!raw) return {};
  const url = new URL(raw);
  // A supervised bot shares its usual eight connections between host and worker.
  // Leave room for one more worker pool during a handover. Preserve explicit operator limits.
  if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', supervised ? '4' : '8');
  if (fixture) {
    const options = [url.searchParams.get('options'), '-c wabp.statistics_origin=fixture'].filter(Boolean).join(' ');
    url.searchParams.set('options', options);
  }
  return { datasourceUrl: url.toString() };
}
