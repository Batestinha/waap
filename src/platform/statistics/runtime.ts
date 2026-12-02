import { prisma } from '../db/prisma';
import { logger } from '../logging/logger';
import { statisticsContext, statisticsOrigin, type StatisticsTraffic } from './context';

let lastWarning = -Infinity;
function collectionError() {
  if (Date.now() - lastWarning > 60_000) {
    lastWarning = Date.now();
    logger.warn('Runtime statistics collection is unavailable');
  }
}

export async function statisticsTrafficFor(binding: string, chat: string, sender = '', at = new Date()): Promise<StatisticsTraffic> {
  const inherited = statisticsOrigin();
  if (inherited && inherited !== 'production') return inherited;
  try {
    const [row] = await prisma.$queryRaw<{ traffic: StatisticsTraffic }[]>`
      SELECT wabp_stats_traffic(${binding},${chat},${sender},${at}::timestamp) AS traffic`;
    return row?.traffic ?? 'unclassified';
  } catch {
    collectionError();
    return 'unclassified';
  }
}

export async function recordStatistic(binding: string, chat: string, metric: string, key: string, detail = '') {
  try {
    await prisma.$queryRaw`SELECT 1 FROM wabp_stats_emit(${binding},${chat},NULL,clock_timestamp() AT TIME ZONE 'UTC',
      ${metric},${key},${detail},0::bigint,${statisticsOrigin() ?? null})`;
  } catch { collectionError(); }
}

export function asStatisticsFixture<T>(run: () => T): T {
  return statisticsContext.run('fixture', run);
}
