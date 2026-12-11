import type { StatisticsTraffic } from './context';
export interface StatisticsReport {
  scope: string;
  traffic: StatisticsTraffic;
  from: string;
  started: string;
  historicalFrom: string;
  importing: boolean;
  dedicated: boolean;
  canAggregate: boolean;
  crews: { id: string; label: string; members: string[] }[];
  totals: Record<string, number>;
  averageSendMs: number | null;
  commands: { name: string; outcome: string; count: number }[];
  series: { at: string; messages: number; sent: number; failed: number }[];
}
