'use strict';
// Run in the release container on the migration network, with the same
// database credentials and mounts as the offline installer. Read-only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { PrismaClient } = require('@prisma/client');
async function check(db, expectedDatabase, databaseRoot) {
  assert(expectedDatabase && databaseRoot, 'Expected database name and plugin database root required');
  const [target] = await db.$queryRawUnsafe('SELECT current_database() AS name');
  assert.equal(target.name, expectedDatabase);
  const rows = await db.pluginInstallation.findMany({
    where: { status: 'INSTALLED' }, select: { installedPath: true, pluginId: true, version: true }
  });
  assert(rows.length, 'Empty plugin installation inventory');
  for (const row of rows) {
    assert(row.installedPath, 'Missing installation directory');
    const pkg = JSON.parse(await fs.readFile(row.installedPath + '/wa-plugin.json', 'utf8'));
    assert.equal(pkg.pluginId, row.pluginId);
    assert.equal(pkg.version, row.version);
  }
  assert((await fs.readdir(databaseRoot)).length, 'Missing plugin database mount');
  console.log('Verified database connection and mounted inventory for', rows.length, 'packages');
}
if (require.main === module) {
  const db = new PrismaClient();
  check(db, process.argv[2], process.argv[3]).catch(error => {
    console.error('Unit storage check failed', error.code ?? error.name);
    process.exitCode = 1;
  }).finally(() => db.$disconnect());
}
module.exports = { check };
