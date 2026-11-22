import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { lstat, rename } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { pluginDatabaseDirectory } from '../runtime/pluginDatabase';
import { migrateCommunityAdminOwner } from './officialPluginIdMigration';

export const adminId = 'official.community-admin';
export const predecessors = ['official.moderation', 'official.doas', 'official.community-subgroups'];
export const eventsId = 'official.community-events';
export type Tx = Prisma.TransactionClient;
const oldActions: Record<string, string> = { 'plugin.moderation.manage': 'moderate', 'doas.configure': 'plugin.configure' };
for (const [permission, actions] of Object.entries({
  moderate: ['inspect', 'moderate', 'membership'],
  'group-info': ['profile', 'message-pin', 'media-profile'],
  'group-settings': ['retention', 'privacy', 'invite-read', 'community-settings'],
  structure: ['group-create', 'community-create', 'chat-delete', 'admin', 'community-fanout'],
  send: ['message-send']
})) for (const action of actions) oldActions['doas.' + action] = permission;

const targetAction = (old: string) => oldActions[old] === 'plugin.configure' ? 'plugin.configure' : 'plugin.community-admin.' + oldActions[old];
const actions = [...new Set([...Object.keys(oldActions), ...Object.keys(oldActions).map(targetAction)])];
const owners = [...predecessors, adminId];
export const backupKeyPrefix = 'host.community-admin.merge.v1.';
const ownerTables = ['PluginInstance', 'PluginIdentityConfig', 'PluginDataRecord', 'PluginDataMigration', 'PluginQuotaUsage', 'MemberStanding'] as const;
const accessTables = ['Permission', 'RolePermission', 'PermissionOverride'] as const;
type Table = typeof ownerTables[number] | typeof accessTables[number];
export type Row = { id: string } & Record<string, unknown>;
export type Rows = Record<Table, Row[]>;
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const record = (value: unknown) => z.record(z.unknown()).parse(value);
const quoted = (table: Table) => Prisma.raw('"' + table + '"');

export async function stateRows(tx: Tx): Promise<Rows> {
  const state = {} as Rows;
  const p = Prisma.sql`SELECT id FROM "Permission" WHERE action IN (${Prisma.join(actions)})`;
  for (const table of [...ownerTables, ...accessTables]) {
    const filter = table === 'Permission' ? Prisma.sql`id IN (${p})` :
      table === 'RolePermission' || table === 'PermissionOverride' ? Prisma.sql`"permissionId" IN (${p})` :
      Prisma.sql`"pluginId" IN (${Prisma.join(owners)})`;
    const rows = await tx.$queryRaw<Array<{ value: Row }>>`SELECT to_jsonb(t) AS value FROM ${quoted(table)} AS t WHERE ${filter} ${table === 'PluginDataRecord' ? Prisma.sql`AND NOT ("pluginId" = ${adminId} AND "scopeId" IS NULL AND starts_with(key, ${backupKeyPrefix}))` : Prisma.empty} ORDER BY id`;
    state[table] = rows.map(row => row.value);
  }
  return state;
}

export function grouped(rows: Row[], fields: string[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = JSON.stringify(fields.map(f => row[f]));
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function combinedConfig(rows: Row[], scopeLevel: boolean) {
  const merged: Record<string, unknown> = {};
  for (const row of rows) {
    const config = { ...record(row.configJson) };
    delete config.enabled;
    if (row.pluginId === 'official.moderation') {
      delete config.requireGroupAdmin;
      delete config.authorityGroupChatIds;
      if (config.suspension) {
        const suspension = { ...record(config.suspension) };
        delete suspension.rejoinGuard;
        config.suspension = suspension;
      }
    }
    for (const [key, value] of Object.entries(config)) {
      if (key in merged && !isDeepStrictEqual(merged[key], value)) throw new Error('Conflicting predecessor setting: ' + key);
      merged[key] = value;
    }
  }
  if (scopeLevel) merged.enabled = rows.some(row => row.enabled === true);
  else if (rows.some(row => typeof record(row.configJson).enabled === 'boolean')) {
    merged.enabled = rows.some(row => record(row.configJson).enabled === true);
  }
  return merged;
}

function permissionGroups(state: Rows, table: 'RolePermission' | 'PermissionOverride') {
  const names = new Map(state.Permission.map(p => [p.id, String(p.action)]));
  const rows = state[table].map(r => {
    const action = names.get(String(r.permissionId))!;
    return { ...r, mappedAction: oldActions[action] ? targetAction(action) : action, old: Boolean(oldActions[action]) };
  });
  return grouped(rows, table === 'RolePermission' ? ['roleId','mappedAction'] : ['scopeId','identityId','mappedAction']).filter(group => group.some(r => r.old));
}

export function validateState(state: Rows) {
  for (const table of ownerTables) {
    if (state[table].some(r => r.pluginId === adminId)) throw new Error('Existing Community Administration Assistant state needs reconciliation.');
  }
  for (const group of grouped(state.PluginInstance, ['scopeId'])) combinedConfig(group, true);
  for (const group of grouped(state.PluginIdentityConfig, ['whatsAppAccountId','identityId','scopeId'])) combinedConfig(group, false);
  for (const group of grouped(state.PluginDataRecord, ['scopeId','key'])) {
    if (group.some(row => !isDeepStrictEqual(row.valueJson, group[0]!.valueJson))) throw new Error('Conflicting plugin-owned records.');
  }
  for (const group of grouped(state.PluginDataMigration, ['whatsAppAccountId','toDataVersion'])) {
    if (group.length > 1 || group.some(row => row.status !== 'APPLIED')) throw new Error('Reconcile outstanding or overlapping plugin data migrations.');
  }
  if (grouped(state.MemberStanding, ['runtimeBindingId','caseRef']).some(group => group.length > 1)) throw new Error('Overlapping member case references.');
  for (const table of ['RolePermission','PermissionOverride'] as const) {
    for (const group of permissionGroups(state, table)) {
      if (group.some(row => row.effect !== group[0]!.effect || row.expiresAt !== group[0]!.expiresAt)) {
        throw new Error('Conflicting grants or expiry dates for ' + group[0]!.mappedAction);
      }
    }
  }
}

export async function applyMergedState(tx: Tx, state: Rows, validateConfig: (config: unknown) => unknown) {
  validateState(state);
  for (const table of ['PluginInstance','PluginIdentityConfig'] as const) {
    const scopeLevel = table === 'PluginInstance';
    for (const group of grouped(state[table], scopeLevel ? ['scopeId'] : ['whatsAppAccountId','identityId','scopeId'])) {
      const config = combinedConfig(group, scopeLevel);
      validateConfig(config);
      const [row, ...rest] = group;
      const ids = rest.map(r => r.id);
      if (scopeLevel) {
        if (ids.length) await tx.pluginInstance.deleteMany({ where: { id: { in: ids } } });
        await tx.pluginInstance.update({ where: { id: row!.id }, data: { pluginId: adminId, configJson: json(config), enabled: config.enabled === true } });
      } else {
        if (ids.length) await tx.pluginIdentityConfig.deleteMany({ where: { id: { in: ids } } });
        await tx.pluginIdentityConfig.update({ where: { id: row!.id }, data: { pluginId: adminId, configJson: json(config) } });
      }
    }
  }
  for (const owner of predecessors) await migrateCommunityAdminOwner(tx, owner);
  await tx.memberStanding.updateMany({ where: { pluginId: { in: predecessors } }, data: { pluginId: adminId } });
  const permissionIds = new Map(state.Permission.map(r => [String(r.action), r.id]));
  for (const action of new Set(Object.keys(oldActions).map(targetAction))) {
    if (permissionIds.has(action)) continue;
    const row = await tx.permission.create({ data: { action, description: 'Community administration permission ' + action } });
    permissionIds.set(action, row.id);
  }
  for (const table of ['RolePermission','PermissionOverride'] as const) {
    for (const group of permissionGroups(state, table)) {
      const targetId = permissionIds.get(String(group[0]!.mappedAction))!;
      const keeper = group.find(r => r.permissionId === targetId) ?? group[0]!;
      const duplicates = group.filter(r => r.id !== keeper.id).map(r => r.id);
      if (duplicates.length) await tx.$executeRaw`DELETE FROM ${quoted(table)} WHERE id IN (${Prisma.join(duplicates)})`;
      if (keeper.permissionId !== targetId) await tx.$executeRaw`UPDATE ${quoted(table)} SET "permissionId" = ${targetId} WHERE id = ${keeper.id}`;
    }
  }
  await tx.permission.deleteMany({ where: { action: { in: Object.keys(oldActions) } } });
}

export interface DatabaseMove { old: string; current: string; identity: string }
export interface DatabaseAccount { accountId: string; databaseRoot: string }
async function directoryIdentity(location: string) {
  try {
    const st = await lstat(location, { bigint: true });
    if (!st.isDirectory()) throw new Error('Unexpected plugin database path: ' + location);
    return st.dev.toString() + ':' + st.ino.toString();
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export async function databaseMoves(accounts: DatabaseAccount[]) {
  const moves: DatabaseMove[] = [];
  for (const { accountId, databaseRoot } of accounts) {
    const current = pluginDatabaseDirectory(databaseRoot, accountId, adminId);
    if (await directoryIdentity(current)) throw new Error('Replacement database directory already exists.');
    for (const previous of predecessors) {
      const old = pluginDatabaseDirectory(databaseRoot, accountId, previous);
      const identity = await directoryIdentity(old);
      if (!identity) continue;
      if (moves.some(m => m.current === current)) throw new Error('Multiple predecessor database directories need reconciliation.');
      moves.push({ old, current, identity });
    }
  }
  return moves;
}
export async function finishDatabaseMoves(moves: DatabaseMove[], reverse = false) {
  for (const move of moves) {
    const from = reverse ? move.current : move.old, to = reverse ? move.old : move.current;
    const [source, target] = await Promise.all([directoryIdentity(from), directoryIdentity(to)]);
    if (target === move.identity && source === null) continue;
    if (source !== move.identity || target !== null) throw new Error('The recorded plugin database directory changed; preserving both paths.');
    await rename(from, to);
    if (await directoryIdentity(to) !== move.identity) throw new Error('Plugin database directory did not move intact.');
  }
}
export function digest(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, canonical(entry)])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(JSON.parse(JSON.stringify(value))))).digest('hex');
}

export async function restoreChangedRows(tx: Tx, before: Rows, after: Rows) {
  const live = await stateRows(tx);
  const changes = new Map<Table, { drop: string[]; restore: Row[] }>();
  for (const table of [...ownerTables, ...accessTables]) {
    const old = new Map(before[table].map(r => [r.id,r])), post = new Map(after[table].map(r => [r.id,r]));
    const now = new Map(live[table].map(r => [r.id,r]));
    const restore: Row[] = [], drop: string[] = [];
    for (const id of new Set([...old.keys(), ...post.keys()])) {
      const original = old.get(id), published = post.get(id);
      if (isDeepStrictEqual(original, published)) continue;
      if (table === 'MemberStanding' && original && published && now.get(id)?.pluginId === adminId) {
        await tx.memberStanding.update({ where: { id }, data: { pluginId: String(original.pluginId) } });
        continue;
      }
      if (!isDeepStrictEqual(now.get(id), published)) throw new Error('State changed after cutover in ' + table + '. Keep the current release until reconciled.');
      if (published) drop.push(id);
      if (original) restore.push(original);
    }
    // Newly created cases remain reversible: SQLite and host standings both return to moderation.
    if (ownerTables.some(t => t === table)) for (const row of live[table]) {
      if (row.pluginId !== adminId || post.has(row.id)) continue;
      if (table !== 'MemberStanding') throw new Error('New ' + table + ' records need reconciliation before rollback.');
      await tx.memberStanding.update({ where: { id: row.id }, data: { pluginId: predecessors[0]! } });
    }
    changes.set(table, { drop, restore });
  }
  // Insert missing old permissions first. Keep new permission definitions for any later grants.
  const permissions = changes.get('Permission')!.restore;
  for (const table of ['Permission', ...ownerTables, 'RolePermission', 'PermissionOverride'] as const) {
    const { drop, restore } = changes.get(table)!;
    if (table !== 'Permission' && drop.length) await tx.$executeRaw`DELETE FROM ${quoted(table)} WHERE id IN (${Prisma.join(drop)})`;
    const rows = table === 'Permission' ? permissions : restore;
    if (rows.length) await tx.$executeRaw`INSERT INTO ${quoted(table)} SELECT * FROM jsonb_populate_recordset(NULL::${quoted(table)}, ${JSON.stringify(rows)}::jsonb)`;
  }
}

