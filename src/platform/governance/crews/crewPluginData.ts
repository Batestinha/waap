import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import type { PluginDataHome } from '../../pluginRuntime/runtime/pluginDatabase';
import { readProfilesMode } from '../units/unitResolver';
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
): Promise<PluginDataHome | undefined> {
  if (!(await readProfilesMode(db)).v2) return undefined;
  const role = crewRoleOf(await readCrews(db), input.runtimeBindingId);
  if (!role?.crew.sharedData) return undefined;
  return { rootDir: path.join(input.pluginDatabaseDir, CREW_PLUGIN_DATA_DIR), owner: role.crew.id };
}
