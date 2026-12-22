import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { currentInvocationUnitId } from '../scopes/unitClockContext';
import type { PluginDatabaseRegistry, PluginDataHome } from '../../pluginRuntime/runtime/pluginDatabase';
import { crewRolesOf, readCrews } from './crewRegistry';

/** Crews' shared plugin data lives under `<plugin database dir>/crews/<crew id>/<plugin>/`. */
export const CREW_PLUGIN_DATA_DIR = 'crews';

type SharedHome = PluginDataHome & { bindingIds: string[]; admissionReceipt?: string | undefined };
export type CrewDataHome = SharedHome & {
  stores: SharedHome[];
  resolve: (unitId?: string) => SharedHome | undefined;
};

/** A reviewed SQLite home belongs to a crew. Resolve the unit each time a plugin uses a handle. */
export async function crewPluginDataHome(
  db: Pick<PrismaClient, 'crewRoster' | 'botSetting' | 'unitAuthority'>,
  input: { runtimeBindingId: string; pluginDatabaseDir: string }
): Promise<CrewDataHome | undefined> {
  const roles = crewRolesOf(await readCrews(db), input.runtimeBindingId);
  const stores: SharedHome[] = [];
  const rootDir = path.join(input.pluginDatabaseDir, CREW_PLUGIN_DATA_DIR);
  for (const { crew } of roles) {
    if (!crew.sharedData) continue;
    const { admissions, admissionReceipt } = crew.sharedData;
    if (admissions && Object.keys(admissions).length)
      await verifyAdmissionHome(path.join(rootDir, crew.id), admissionReceipt, Object.keys(admissions));
    stores.push({ rootDir, owner: crew.id, admissionReceipt,
      bindingIds: [crew.employerBindingId, ...crew.workers.map(w => w.bindingId)] });
  }
  if (!stores.length) return;
  const units = await db.unitAuthority.findMany({ where: { OR: [
    { crewId: { in: roles.map(r => r.crew.id) } },
    { solo: { account: { runtimeBinding: { id: input.runtimeBindingId } } } }
  ] }, select: { crewId: true, unitId: true, unit: { select: { profiles: { select: { profileId: true } } } } } });
  const owners = new Map<string,string | null>();
  for (const row of units) {
    owners.set(row.unitId, row.crewId);
    for (const p of row.unit.profiles) owners.set(p.profileId, row.crewId);
  }
  return { ...stores[0]!, stores, resolve(scope = currentInvocationUnitId()) {
    if (scope && owners.has(scope)) return stores.find(home => home.owner === owners.get(scope));
    if (roles.length === 1 && (!scope || !units.length)) return stores[0];
    throw new Error('Refresh the runtime and select an assigned unit before using a shared plugin database.');
  } };
}

/** Handles and prepared statements can be cached across invocations. Resolve again on execution. */
export function scopedRegistry(home: CrewDataHome, fallback: PluginDataHome,
  create: (selected: PluginDataHome) => PluginDatabaseRegistry): PluginDatabaseRegistry {
  const registries = new Map<PluginDataHome, PluginDatabaseRegistry>();
  const current = (name: string) => {
    const selected = home.resolve() ?? fallback;
    let registry = registries.get(selected);
    if (!registry) { registry = create(selected); registries.set(selected, registry); }
    return registry.open(name);
  };
  return {
    open: name => ({
      name, get filePath() { return current(name).filePath; },
      exec: sql => current(name).exec(sql),
      all: (sql, ...args) => current(name).all(sql, ...args),
      get: (sql, ...args) => current(name).get(sql, ...args),
      run: (sql, ...args) => current(name).run(sql, ...args),
      transaction: fn => current(name).transaction(fn),
      prepare: sql => ({
        all: (...args) => current(name).prepare(sql).all(...args),
        get: (...args) => current(name).prepare(sql).get(...args),
        run: (...args) => current(name).prepare(sql).run(...args)
      }),
      close: () => current(name).close()
    }),
    closeAll() { for (const registry of registries.values()) registry.closeAll(); registries.clear(); }
  };
}

/** The receipt identifies the reviewed cutover. Database hashes change after serving the first event. */
export async function verifyAdmissionHome(directory: string, digest: string | undefined, scopes: string[]) {
  const bytes = await readFile(path.join(directory, 'admission-receipt.json'));
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Unverified crew cutover receipt.');
  const receipt = JSON.parse(bytes.toString()) as { scopes: string[]; databases: string[] };
  if (!Array.isArray(receipt.scopes) || scopes.some(id => !receipt.scopes.includes(id)) ||
      !Array.isArray(receipt.databases) || !receipt.databases.length) throw new Error('Incomplete crew cutover.');
  for (const relative of receipt.databases) {
    if (!/^[a-z0-9][a-z0-9.-]+\/[a-z0-9_-]+\.sqlite$/i.test(relative)) throw new Error('Invalid shared database path.');
    const file = await stat(path.join(directory, relative));
    if (!file.isFile() || !file.size) throw new Error('Missing crew database.');
  }
}
