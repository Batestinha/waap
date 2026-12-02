/**
 * Historical adapter: the 12-2026 plugin ID rename. Moves everything the host stores under the five former IDs, in one
 * offline transaction with every plugin runtime stopped. Service IDs (`official.<old>.<name>.vN`) are wire identities
 * and keep the former ID, as do the calendar UIDs inside Event Manager's own database.
 */
import { Prisma } from '@prisma/client';
import { finishDatabaseMoves, type DatabaseAccount, type DatabaseMove, type Tx } from './communityAdminMigration';
import { pluginDatabaseDirectory } from '../runtime/pluginDatabase';
import { lstat } from 'node:fs/promises';

export const PLUGIN_REIDS: Readonly<Record<string, string>> = {
  'official.community-admin': 'official.admin-assistant',
  'official.community-events': 'official.event-manager',
  'official.community-permanent-member-tag': 'official.sticky-member-tags',
  'official.send-group-history': 'official.archive-courier',
  'official.workspace-calendar': 'official.calendar'
};

export type RenameMap = ReadonlyArray<readonly [from: string, to: string]>;
export const forward: RenameMap = Object.entries(PLUGIN_REIDS);
export const backward: RenameMap = forward.map(([from, to]) => [to, from] as const);

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const short = (id: string) => id.slice('official.'.length);

/** The same expression is used by PostgreSQL and by JavaScript, so the tests can check it without a database. */
export function idPattern(id: string): string {
  return `${escape(id)}(?!\\.[a-z][a-z.-]*\\.v[0-9])(?!-?[a-z])`;
}

/** Permission actions drop the `official.` prefix: plugin.community-admin.moderate. */
export function permissionPattern(id: string): string {
  return `(^|[^a-z0-9_.-])plugin\\.${escape(short(id))}\\.(?=[a-z])`;
}

export function renameText(text: string, map: RenameMap): string {
  return map.reduce((value, [from, to]) => value
    .replace(new RegExp(idPattern(from), 'g'), to)
    .replace(new RegExp(permissionPattern(from), 'g'), (_, lead: string) => `${lead}plugin.${short(to)}.`), text);
}

/** Columns that hold exactly one plugin ID. */
const idColumns: ReadonlyArray<readonly [table: string, column: string]> = [
  ['PluginInstance', 'pluginId'], ['PluginIdentityConfig', 'pluginId'], ['PluginDataRecord', 'pluginId'],
  ['PluginDataMigration', 'pluginId'], ['PluginQuotaUsage', 'pluginId'], ['ScopeGroup', 'derivedByPluginId'],
  ['TopologyCoverageGrant', 'pluginId'], ['TopologyCoverageOwnership', 'pluginId'], ['HostDecisionOwnership', 'pluginId'],
  ['AccessRestriction', 'pluginId'], ['TopologyCoverageShadowDecision', 'pluginId']
];

/**
 * Text and JSON that embed plugin IDs: role and permission names, saved bot texts (both the setting key and the message
 * keys inside it), and outbox dedupe keys. Missing a dedupe key would let a plugin send an old announcement again.
 */
const textColumns: ReadonlyArray<readonly [table: string, column: string, json: boolean]> = [
  ['Role', 'name', false], ['Permission', 'action', false], ['OutboxMessage', 'dedupeKey', false],
  ['RuntimeSetting', 'key', false], ['RuntimeSetting', 'valueJson', true], ['BotSetting', 'valueJson', true],
  ['PluginInstance', 'configJson', true], ['PluginIdentityConfig', 'configJson', true],
  ['LanguagePackInstallation', 'catalogsJson', true], ['LanguagePackInstallation', 'sourceCatalogsJson', true],
  ['LanguagePackInstallation', 'manifestJson', true], ['LanguagePackInstallation', 'sourceProvenanceJson', true],
  ['LanguagePackInstallation', 'refreshConflictsJson', true]
];

/** Recovery records written by earlier cutovers are covered by a digest in their receipt: never edit them. */
const protectedRecords = Prisma.sql`starts_with(key, 'host.')`;
const name = (value: string) => Prisma.raw(`"${value}"`);

export async function renameStoredIds(tx: Tx, map: RenameMap): Promise<Record<string, number>> {
  const changed: Record<string, number> = {};
  const count = (key: string, rows: number) => { if (rows) changed[key] = (changed[key] ?? 0) + rows; };
  for (const [from, to] of map) {
    for (const [table, column] of idColumns) {
      count(`${table}.${column}`, await tx.$executeRaw`UPDATE ${name(table)} SET ${name(column)} = ${to} WHERE ${name(column)} = ${from}`);
    }
    const patterns: ReadonlyArray<readonly [string, string]> = [
      [idPattern(from), to], [permissionPattern(from), `\\1plugin.${short(to)}.`]
    ];
    for (const [pattern, replacement] of patterns) {
      for (const [table, column, json] of textColumns) {
        const cast = json ? Prisma.raw('::jsonb') : Prisma.empty;
        count(`${table}.${column}`, await tx.$executeRaw`UPDATE ${name(table)}
          SET ${name(column)} = regexp_replace(${name(column)}::text, ${pattern}, ${replacement}, 'g')${cast}
          WHERE ${name(column)}::text ~ ${pattern}`);
      }
      count('PluginDataRecord.valueJson', await tx.$executeRaw`UPDATE "PluginDataRecord"
        SET "valueJson" = regexp_replace("valueJson"::text, ${pattern}, ${replacement}, 'g')::jsonb
        WHERE "valueJson"::text ~ ${pattern} AND NOT (${protectedRecords})`);
    }
  }
  return changed;
}

/** Nothing may already live under a target ID: the rename never merges. */
export async function occupiedTargets(tx: Tx, map: RenameMap): Promise<string[]> {
  const found: string[] = [];
  for (const [, to] of map) {
    for (const [table, column] of idColumns) {
      const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM ${name(table)} WHERE ${name(column)} = ${to} LIMIT 1`;
      if (rows.length) found.push(`${table}:${to}`);
    }
    const roles = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "Role" WHERE starts_with(name, ${`${to}:`}) LIMIT 1`;
    if (roles.length) found.push(`Role:${to}`);
  }
  return found;
}

async function identity(location: string): Promise<string | null> {
  try {
    const stat = await lstat(location, { bigint: true });
    if (!stat.isDirectory()) throw new Error(`Unexpected plugin database path: ${location}`);
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function reidDatabaseMoves(accounts: readonly DatabaseAccount[]): Promise<DatabaseMove[]> {
  const moves: DatabaseMove[] = [];
  for (const { accountId, databaseRoot } of accounts) {
    for (const [from, to] of forward) {
      const old = pluginDatabaseDirectory(databaseRoot, accountId, from);
      const current = pluginDatabaseDirectory(databaseRoot, accountId, to);
      const found = await identity(old);
      if (!found) continue;
      if (await identity(current)) throw new Error(`Replacement database directory already exists: ${current}`);
      moves.push({ old, current, identity: found });
    }
  }
  return moves;
}

export { finishDatabaseMoves };
