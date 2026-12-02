import { AsyncLocalStorage } from 'node:async_hooks';

export type StatisticsTraffic = 'production' | 'fixture' | 'unclassified';
export const statisticsContext = new AsyncLocalStorage<StatisticsTraffic>();

/** Trusted application context. WhatsApp message bodies and plugin parameters cannot set it. */
export function statisticsOrigin(): StatisticsTraffic | undefined {
  return process.env.WABP_STATISTICS_FIXTURE === 'true' ? 'fixture' : statisticsContext.getStore();
}
