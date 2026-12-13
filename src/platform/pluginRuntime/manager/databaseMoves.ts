import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { lstat, rename } from 'node:fs/promises';
export type Tx = Prisma.TransactionClient;
export interface DatabaseMove { old: string; current: string; identity: string }
export interface DatabaseAccount { accountId: string; databaseRoot: string }
async function directoryIdentity(location: string) {
  try {
    const st = await lstat(location, { bigint: true });
    if (!st.isDirectory()) throw new Error('Unexpected plugin database path: ' + location);
    return st.dev.toString() + ':' + st.ino.toString();
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export async function finishDatabaseMoves(moves: DatabaseMove[], reverse = false) {
  for (const move of moves) {
    const from = reverse ? move.current : move.old, to = reverse ? move.old : move.current;
    const [source, target] = await Promise.all([directoryIdentity(from), directoryIdentity(to)]);
    if (target === move.identity && source === null) continue;
    if (source !== move.identity || target !== null) throw new Error('The recorded plugin database directory changed; preserving both paths.');
    await rename(from, to);
    if (await directoryIdentity(to) !== move.identity) throw new Error('Plugin database directory did not move intact.');
  }
}
export function digest(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, canonical(entry)])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(JSON.parse(JSON.stringify(value))))).digest('hex');
}
