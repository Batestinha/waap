import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import type { PluginDataHome } from '../../pluginRuntime/runtime/pluginDatabase';
import { crewRoleOf, readCrews } from './crewRegistry';

/** Crews' shared plugin data lives under `<plugin database dir>/crews/<crew id>/<plugin>/`. */
export const CREW_PLUGIN_DATA_DIR = 'crews';

/**
 * Bot Profiles v2: the folder crew-shared plugins of this bot use, once its crew's plugin data moved there (the crew's
 * `sharedData` mark, set by the cut-over while the crew's bots are stopped). Undefined: each bot keeps its own set.
 * Read once at startup: joining or leaving a crew, and the cut-over, restart the bot.
 */
export async function crewPluginDataHome(
  db: Pick<PrismaClient, 'botSetting'>,
  input: { runtimeBindingId: string; pluginDatabaseDir: string }
): Promise<(PluginDataHome & { bindingIds: string[]; admissionReceipt?: string | undefined }) | undefined> {

  const role = crewRoleOf(await readCrews(db), input.runtimeBindingId);
  if (!role?.crew.sharedData) return undefined;
  const rootDir = path.join(input.pluginDatabaseDir, CREW_PLUGIN_DATA_DIR);
  const { admissions, admissionReceipt } = role.crew.sharedData;
  if (admissions && Object.keys(admissions).length) {
    await verifyAdmissionHome(path.join(rootDir, role.crew.id), admissionReceipt, Object.keys(admissions));
  }
  return { rootDir, owner: role.crew.id, admissionReceipt,
    bindingIds: [role.crew.employerBindingId, ...role.crew.workers.map(worker => worker.bindingId)] };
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
