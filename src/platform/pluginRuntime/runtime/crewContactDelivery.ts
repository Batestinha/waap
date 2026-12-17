import type { PrismaClient } from '@prisma/client';
import { readCrews, crewRolesOf } from '../../governance/crews/crewRegistry';
import type { PluginManifest } from '../manifest';
import { receiveCrewContact, type NativeCrewContactHost } from './pluginContactCapabilities';
import { acknowledgeCrewItem } from './pluginCrewCollection';

/** The publisher selects its audience. Each live recipient applies and verifies its own WhatsApp contact writes. */
export function startCrewContactDelivery(db: PrismaClient, bindingId: string,
  host: Omit<NativeCrewContactHost, 'manifest' | 'crewDb' | 'bindingId'>, manifestFor: (id: string) => PluginManifest | undefined,
  onError: (error: unknown) => void) {
  let stopping = false;
  let running: Promise<void> | undefined;
  async function poll() {
    const members = crewRolesOf(await readCrews(db), bindingId);
    if (!members.length) return;
    const ids = members.map(m => m.crew.id);
    const units = await db.unitAuthority.findMany({ where: { crewId: { in: ids } }, select: { unitId: true } });
    const stores = [...ids, ...units.map(u => 'unit/' + u.unitId)];
    const ready = await db.runtimeBinding.findFirst({ where: { id: bindingId, desiredRunning: true, whatsAppSession: { state: 'READY' } }, select: { id: true } });
    if (!ready) return;
    const rows = await db.$queryRaw<{ id: string; pluginId: string; revision: number }[]>`SELECT i.id, i."pluginId", i.revision
      FROM "PluginCrewItem" i LEFT JOIN "PluginCrewReceipt" r ON r."itemId"=i.id AND r."bindingId"=${bindingId}
      WHERE i."crewId"=ANY(${stores}::text[]) AND i."sourceBindingId"<>${bindingId} AND NOT i.deleted
        AND i.value->>'kind'='saved-contact' AND i.value->>'audience'='crew'
        AND (r.revision IS DISTINCT FROM i.revision OR (r.status='retry' AND r."updatedAt" < now() - interval '10 minutes'))
      ORDER BY r."updatedAt" NULLS FIRST, i.id LIMIT 3`;
    for (const row of rows) {
      if (stopping) break;
      const manifest = manifestFor(row.pluginId);
      const status = manifest ? await receiveCrewContact({ ...host, manifest, crewDb: db, bindingId }, row.id, row.revision)
        .catch(() => 'retry' as const) : 'retry';
      await acknowledgeCrewItem(db, bindingId, row.id, row.revision, status);
    }
  }
  const timer = setInterval(() => {
    if (!running && !stopping) running = poll().catch(onError).finally(() => { running = undefined; });
  }, 60_000);
  timer.unref();
  return async () => { stopping = true; clearInterval(timer); await running; };
}
