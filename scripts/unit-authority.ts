import { PrismaClient } from '@prisma/client';
import { migrateUnits } from '../src/platform/governance/units/migration';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const backupReceipt = process.env.WAAP_VERIFIED_BACKUP_RECEIPT?.trim();
if (apply && !backupReceipt) throw new Error('Record a verified recovery receipt before activation.');
const roots: Record<string, string> = Object.create(null);
const defer: string[] = [];
const unassigned: string[] = [];
const crews: Record<string, string> = Object.create(null);
for (const arg of args) {
  if (arg === '--apply' || arg === '--preview' && !apply) continue;
  const deferred = /^--defer=(.+)$/.exec(arg);
  if (deferred) { defer.push(deferred[1]!); continue; }
  const idle = /^--unassigned=(.+)$/.exec(arg);
  if (idle) { unassigned.push(idle[1]!); continue; }
  const party = /^--crew=([^=]+)=([^=]+)$/.exec(arg);
  if (party && !crews[party[1]!]) { crews[party[1]!] = party[2]!; continue; }
  const root = /^--root=([^=]+)=([^=]+)$/.exec(arg);
  if (!root || roots[root[1]!]) throw new Error('Use --preview or --apply and --defer=UNIT or --root=UNIT=PROFILE.');
  roots[root[1]!] = root[2]!;
}
const db = new PrismaClient();
migrateUnits(db, apply, { defer, roots, crews, unassigned, ...(backupReceipt && { backupReceipt }) })
  .then(report => console.log(JSON.stringify(report, null, 2)))
  .catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
