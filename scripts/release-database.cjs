'use strict';
// Used by both the release migration service and standalone console startup.
const { PrismaClient } = require('@prisma/client');
const { execFileSync } = require('node:child_process');
const { assertPackageBuild } = require('../dist/src/platform/pluginRuntime/manager/pluginSdkFloor.js');
const history = require('../prisma/upgrades/predecessor.json');
const baseline = '20261218160000_unit_profile_baseline';
const prisma = (...args) => execFileSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], { stdio: 'inherit' });

async function inspect(db) {
  const [inventory] = await db.$queryRawUnsafe(`SELECT to_regclass('public."PluginInstallation"') IS NOT NULL AS installed,
    to_regclass('public._prisma_migrations') IS NOT NULL AS managed,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='PluginDataRecord' AND column_name='unitId') AS upgraded`);
  if (!inventory.installed && !inventory.managed) return 'fresh';
  if (!inventory.installed || !inventory.managed) throw Error('Incomplete installation inventory or migration history');
  const rows = await db.pluginInstallation.findMany({ where: { status: { not: 'REMOVED' } },
    select: { pluginId: true, version: true, status: true, installedPath: true, packageManifestJson: true } });
  const errors = [];
  for (const row of rows) {
    try {
      await assertPackageBuild({ ...row.packageManifestJson, pluginId: row.pluginId, version: row.version }, row.installedPath);
      if (row.status !== 'INSTALLED') throw Error(row.pluginId + ' has an unresolved installation');
    } catch (error) { errors.push(error.message); }
  }
  if (errors.length) throw Error(errors.join('\n'));
  const migrations = await db.$queryRawUnsafe('SELECT migration_name, checksum, finished_at FROM "_prisma_migrations" WHERE rolled_back_at IS NULL');
  if (migrations.some(row => !row.finished_at)) throw Error('Resolve incomplete migrations before upgrading');
  if (migrations.some(row => row.migration_name === baseline)) {
    if (!inventory.upgraded) throw Error('Baseline does not match the database');
    return 'current';
  }
  if (migrations.length !== Object.keys(history).length ||
      !Object.entries(history).every(([name, hash]) => migrations.some(row => row.migration_name === name && row.checksum === hash))) {
    throw Error('Unknown predecessor schema. Complete the transition release before upgrading.');
  }
  return inventory.upgraded ? 'resume' : 'upgrade';
}

async function main() {
  const db = new PrismaClient();
  const state = await inspect(db).finally(() => db.$disconnect());
  console.log('Plugin inventory passed. Database state: ' + state);
  if (process.argv.includes('--check')) return;
  if (state === 'upgrade') prisma('db', 'execute', '--schema', 'prisma/schema.prisma', '--file', 'prisma/upgrades/unit-ownership.sql');
  if (state === 'upgrade' || state === 'resume') prisma('migrate', 'resolve', '--applied', baseline);
  prisma('migrate', 'deploy');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { inspect };
