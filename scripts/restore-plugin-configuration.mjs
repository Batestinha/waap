// Run in the stopped application's image with its normal DB environment.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { restorePluginConfigurationSnapshot } = require('../dist/src/platform/pluginRuntime/manager/pluginConfigurationMigration.js');
const [pluginId, accountId, backupKey, apply] = process.argv.slice(2);
if (!pluginId || !accountId || !backupKey || apply !== '--apply') {
  throw new Error('Usage: node scripts/restore-plugin-configuration.mjs PLUGIN_ID ACCOUNT_ID BACKUP_KEY --apply (stop affected runtimes first)');
}
const db = new PrismaClient();
try { console.log(JSON.stringify(await restorePluginConfigurationSnapshot(db, pluginId, accountId, backupKey))); }
finally { await db.$disconnect(); }
