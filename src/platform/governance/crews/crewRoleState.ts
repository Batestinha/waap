import type { PrismaClient } from '@prisma/client';
import { PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS } from '../../pluginRuntime/manager/pluginRemovalState';
import { accountRuntimePluginConsumerKey } from '../../pluginRuntime/runtime/pluginRuntimeRevisionService';

/**
 * Where each crew bot stands for the crew roles the host's crew relay fails over (crewRoles.ts), as the bots record it:
 * which roles it serves and can serve now, when the relay last checked it and last sent it a request, and whether an
 * operator took it out of a role by hand. The Bot crews page and the crew restart turn (crewRecycleTurn.ts) read it.
 * Kept apart from crewRoles.ts and crewRegistry.ts so both can use it without an import cycle.
 */
export const CREW_ROLE_READINESS_KEY_PREFIX = 'runtime.crewRoleReadiness.v1.';
export const CREW_ROLE_DRAIN_KEY_PREFIX = 'runtime.crewRoleDrain.v1.';
/** How long a crew member must have been ready before it counts as ready: the relay checks every 2 s. */
export const CREW_READY_SETTLE_MS = 5_000;
/**
 * A crew member whose plugin runtime wrote nothing (heartbeat, drain, stop, start) for this long is gone, not
 * restarting: a restarting runtime writes its stop and, seconds later, its start.
 */
export const CREW_PEER_GONE_MS = 2 * PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS;

/** One bot's own record, written by its running process (crewRecycleTurn.ts CrewRoleReadinessPublisher). */
export interface CrewRoleReadiness {
  processInstanceId: string;
  /** The crew roles this bot serves. */
  roles: string[];
  /** The roles it can serve now. */
  ready: string[];
  /** When `ready` last changed. */
  since: string;
  /** When the crew relay last checked it (recorded at most once a minute). */
  relayCheckedAt?: string | undefined;
  /** When the crew relay last sent it a request (recorded at most once a minute). */
  relayedAt?: string | undefined;
}

/** Roles an operator took this bot out of by hand (Bot crews page, action crew.role.drain). */
export interface CrewRoleDrain {
  roles: string[];
  at: string;
  by: string;
  reason: string;
}

export function crewRoleReadinessKey(bindingId: string): string {
  return `${CREW_ROLE_READINESS_KEY_PREFIX}${bindingId}`;
}

export function crewRoleDrainKey(bindingId: string): string {
  return `${CREW_ROLE_DRAIN_KEY_PREFIX}${bindingId}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function texts(list: unknown): string[] | undefined {
  return Array.isArray(list) && list.every((item) => typeof item === 'string') ? list as string[] : undefined;
}

export function parseCrewRoleReadiness(value: unknown): CrewRoleReadiness | undefined {
  if (!isObject(value)) return undefined;
  const roles = texts(value.roles);
  const ready = texts(value.ready);
  if (typeof value.processInstanceId !== 'string' || !roles || !ready || typeof value.since !== 'string') return undefined;
  return {
    processInstanceId: value.processInstanceId, roles, ready, since: value.since,
    ...(typeof value.relayCheckedAt === 'string' ? { relayCheckedAt: value.relayCheckedAt } : {}),
    ...(typeof value.relayedAt === 'string' ? { relayedAt: value.relayedAt } : {})
  };
}

export function parseCrewRoleDrain(value: unknown): CrewRoleDrain | undefined {
  if (!isObject(value)) return undefined;
  const roles = texts(value.roles);
  return roles?.length && typeof value.at === 'string' && typeof value.by === 'string' && typeof value.reason === 'string'
    ? { roles, at: value.at, by: value.by, reason: value.reason } : undefined;
}

export interface CrewRoleMemberState {
  bindingId: string;
  /** The crew roles it serves, from its latest record ([] when it never recorded one). */
  roles: string[];
  /** Its plugin runtime wrote within CREW_PEER_GONE_MS: running, or restarting. */
  present: boolean;
  /** Its runtime is up now (loading or active, fresh heartbeat). */
  running: boolean;
  /** The roles its running process can serve now (never a role it was taken out of). */
  ready: string[];
  /** Since when it has been ready for them; null while it is not ready. */
  readySince: string | null;
  /** The plugin revision its current process was built for (crewRecycleTurn.ts); null without a runtime row. */
  targetRevision: number | null;
  drained: CrewRoleDrain | null;
  relayCheckedAt: string | null;
  relayedAt: string | null;
}

/** The crew-role state of these bots, from their records, drains and plugin runtime activations. */
export async function readCrewRoleStates(
  db: Pick<PrismaClient, 'botSetting' | 'pluginRuntimeActivation'>,
  bindingIds: readonly string[],
  now: number = Date.now()
): Promise<Map<string, CrewRoleMemberState>> {
  const result = new Map<string, CrewRoleMemberState>();
  if (!bindingIds.length) return result;
  const [settings, activations] = await Promise.all([
    db.botSetting.findMany({ where: { key: { in: bindingIds.flatMap((id) => [crewRoleReadinessKey(id), crewRoleDrainKey(id)]) } } }),
    db.pluginRuntimeActivation.findMany({ where: { consumerKey: { in: bindingIds.map(accountRuntimePluginConsumerKey) } } })
  ]);
  const setting = new Map<string, unknown>(settings.map((row) => [row.key, row.valueJson]));
  const activationOf = new Map<string, (typeof activations)[number]>(activations.map((row) => [row.consumerKey, row]));
  for (const bindingId of bindingIds) {
    const record = parseCrewRoleReadiness(setting.get(crewRoleReadinessKey(bindingId)));
    const drained = parseCrewRoleDrain(setting.get(crewRoleDrainKey(bindingId))) ?? null;
    const activation = activationOf.get(accountRuntimePluginConsumerKey(bindingId));
    const quiet = activation ? now - activation.heartbeatAt.getTime() : Number.POSITIVE_INFINITY;
    const up = activation?.state === 'LOADING' || activation?.state === 'ACTIVE';
    const current = Boolean(record && activation && up && quiet <= CREW_PEER_GONE_MS
      && record.processInstanceId === activation.processInstanceId);
    const ready = current ? record!.ready.filter((role) => !drained?.roles.includes(role)) : [];
    result.set(bindingId, {
      bindingId,
      roles: record?.roles ?? [],
      present: quiet <= CREW_PEER_GONE_MS,
      running: up && quiet <= PLUGIN_RUNTIME_HEARTBEAT_FRESHNESS_MS,
      ready,
      readySince: ready.length ? record!.since : null,
      targetRevision: activation?.targetRevision ?? null,
      drained,
      relayCheckedAt: record?.relayCheckedAt ?? null,
      relayedAt: record?.relayedAt ?? null
    });
  }
  return result;
}
