import type { PrismaClient } from '@prisma/client';

/** Drain acknowledgements are the last writes. After that, stop Prisma's binary engine
 * explicitly because the runtime takes over the signal handlers Prisma installs. */
export async function exitAfterDisconnect(db: Pick<PrismaClient, '$disconnect'>, code: number): Promise<never> {
  const deadline = setTimeout(() => process.exit(1), 3000);
  try {
    await db.$disconnect();
  } catch {
    console.error('Failed to disconnect the runtime database during shutdown');
    code = 1;
  } finally {
    clearTimeout(deadline);
  }
  process.exit(code);
}
