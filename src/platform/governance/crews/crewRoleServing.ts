import type { PrismaClient } from '@prisma/client';

/**
 * When a crew standby last served a crew role for its employer (crewRoles.ts records it; the Bot crews page reads it).
 * Kept apart from crewRoles.ts so the crew registry can read it without an import cycle.
 */
export const CREW_ROLE_SERVING_KEY_PREFIX = 'runtime.crewRoleServing.v1.';

export interface CrewRoleServing {
  role: string;
  /** When this standby began serving the role for its employer (the first relayed request after a 10 min gap). */
  since: string;
  lastAt: string;
  employerBindingId: string;
}

export async function readCrewRoleServing(db: Pick<PrismaClient, 'botSetting'>, bindingIds: string[]): Promise<Map<string, CrewRoleServing[]>> {
  const result = new Map<string, CrewRoleServing[]>();
  if (!bindingIds.length) return result;
  const rows = await db.botSetting.findMany({
    where: { key: { in: bindingIds.map((id) => `${CREW_ROLE_SERVING_KEY_PREFIX}${id}`) } }
  });
  for (const row of rows) {
    const bindingId = row.key.slice(CREW_ROLE_SERVING_KEY_PREFIX.length);
    const value = row.valueJson && typeof row.valueJson === 'object' && !Array.isArray(row.valueJson)
      ? Object.values(row.valueJson as Record<string, unknown>) : [];
    result.set(bindingId, value.flatMap((entry): CrewRoleServing[] => {
      if (!entry || typeof entry !== 'object') return [];
      const e = entry as Partial<CrewRoleServing>;
      return typeof e.role === 'string' && typeof e.since === 'string' && typeof e.lastAt === 'string'
        && typeof e.employerBindingId === 'string'
        ? [{ role: e.role, since: e.since, lastAt: e.lastAt, employerBindingId: e.employerBindingId }] : [];
    }));
  }
  return result;
}
