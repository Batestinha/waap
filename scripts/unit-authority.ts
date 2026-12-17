import { PrismaClient } from '@prisma/client';
import { migrateUnits } from '../src/platform/governance/units/migration';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const backupReceipt = process.env.WAAP_VERIFIED_BACKUP_RECEIPT?.trim();
if (apply && !backupReceipt) throw new Error('Record a verified recovery receipt before activation.');
const roots: Record<string, string> = Object.create(null);
const defer: string[] = [];
for (const arg of args) {
  if (arg === '--apply' || arg === '--preview' && !apply) continue;
  const deferred = /^--defer=(.+)$/.exec(arg);
  if (deferred) { defer.push(deferred[1]!); continue; }
  const root = /^--root=([^=]+)=([^=]+)$/.exec(arg);
  if (!root || roots[root[1]!]) throw new Error('Use --preview or --apply and --defer=UNIT or --root=UNIT=PROFILE.');
  roots[root[1]!] = root[2]!;
}
const db = new PrismaClient();
migrateUnits(db, apply, { defer, roots, ...(backupReceipt && { backupReceipt }) })
  .then(report => console.log(JSON.stringify(report, null, 2)))
  .catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
