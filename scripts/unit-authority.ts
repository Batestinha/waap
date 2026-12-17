import { PrismaClient } from '@prisma/client';
import { migrateUnits } from '../src/platform/governance/units/migration';

const db = new PrismaClient();
const apply = process.argv[2] === '--apply';
if (apply && !process.env.WAAP_VERIFIED_BACKUP_RECEIPT) throw new Error('Record a verified recovery receipt before activation.');
migrateUnits(db, apply).then(report => console.log(JSON.stringify(report, null, 2)))
  .catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
