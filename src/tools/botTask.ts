import { prisma } from '../platform/db/prisma';
import { PluginRuntimeLoader } from '../platform/pluginRuntime/manager/pluginRuntimeLoader';
import { runBotTask } from '../platform/bots/execution';

async function main() {
  const [botId, pluginId, environment = 'background', unitId] = process.argv.slice(2);
  if (!botId || !pluginId || (environment !== 'background' && environment !== 'integration')) {
    throw new Error('Usage: botTask BOT_ID PLUGIN_ID [background|integration] [UNIT_ID]');
  }
  const loader = new PluginRuntimeLoader({ db: prisma, policy: { allowLocalDev: false, allowUnverifiedLoad: false } });
  const { pluginRecords } = await loader.loadPlugins();
  const record = pluginRecords.find(item => item.plugin.manifest.pluginId === pluginId);
  if (!record) throw new Error('Plugin is unavailable.');
  const result = await runBotTask(prisma, record.plugin, botId, environment, undefined, unitId);
  if (!result) throw new Error('No eligible task for this bot and environment.');
  if (result.reply) process.stdout.write(result.reply + '\n');
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Task failed');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
