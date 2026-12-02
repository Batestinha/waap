import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { readCrews } from '../governance/crews/crewRegistry';
import { logger } from '../logging/logger';
import type { StatisticsReport } from './contracts';

const querySchema = z.object({
  view: z.enum(['account','crew','all']).default('account'),
  runtimeBindingId: z.string().min(1).max(160).optional(),
  crewId: z.string().min(1).max(160).optional(),
  range: z.enum(['24h','7d','30d','90d']).default('7d'),
  traffic: z.enum(['production','fixture','unclassified']).default('production')
}).strict();
const HOUR = 3_600_000;
const hours = { '24h': 24, '7d': 168, '30d': 720, '90d': 2160 };
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** Aggregate and checkpoint in bounded statements. Multiple consoles may drain the same inbox. */
export class StatisticsService {
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private running?: Promise<void>;
  constructor(private readonly db: PrismaClient) {}

  start() {
    if (this.active) return;
    this.active = true;
    const schedule = (delay: number) => {
      if (!this.active) return;
      this.timer = setTimeout(() => { this.running = tick(); }, delay);
      this.timer.unref();
    };
    let idle = 10_000;
    const tick = async () => {
      try {
        const [progress] = await this.db.$queryRaw<{n:number}[]>`SELECT wabp_stats_import_page(128) AS n`;
        const [work] = await this.db.$queryRaw<{n:number}[]>`SELECT wabp_stats_rollup(512) AS n`;
        const expired = await this.db.$executeRaw`DELETE FROM "StatisticSeen" WHERE ctid IN
          (SELECT ctid FROM "StatisticSeen" WHERE at < (now() AT TIME ZONE 'UTC')-interval '90 days' LIMIT 1000)`;
        await this.db.$executeRaw`DELETE FROM "StatisticHour" WHERE ctid IN
          (SELECT ctid FROM "StatisticHour" WHERE hour < date_trunc('hour',now() AT TIME ZONE 'UTC')-interval '90 days' LIMIT 512)`;
        idle = progress?.n || work?.n === 512 || expired === 1000 ? 1000 : work?.n ? 10_000 : Math.min(idle*2,60_000);
      } catch {
        logger.warn('Statistics collector will retry its last checkpoint');
        idle = 60_000;
      } finally { schedule(idle); }
    };
    schedule(100);
  }

  async stop() { this.active = false; clearTimeout(this.timer); await this.running; }

  async report(input: unknown, canAggregate: boolean, now = new Date()): Promise<StatisticsReport> {
    const q = querySchema.parse(input);
    if (q.view !== 'account' && !canAggregate) throw fail(403,'Full console access is required for combined statistics.');
    if (q.view === 'account' && !q.runtimeBindingId || q.view === 'crew' && !q.crewId) throw fail(400,'Choose an account or crew.');
    const scope = q.view === 'all' ? 'all' : q.view + '/' + (q.view === 'crew' ? q.crewId : q.runtimeBindingId);
    const end = new Date(Math.floor(now.getTime()/HOUR)*HOUR+HOUR);
    const from = new Date(end.getTime()-hours[q.range]*HOUR);
    const [accounts, registry, historicalCrews, coverage, importCount] = await Promise.all([
      this.db.runtimeBinding.findMany({ select: { id:true,displayName:true,account:{select:{displayName:true}} } }),
      canAggregate ? readCrews(this.db) : { crews: [] },
      canAggregate ? this.db.$queryRaw<{ id: string; employer: string; members: string[] }[]>`WITH history AS (
        (SELECT since,document FROM "StatisticPolicy" WHERE kind='crew-directory' AND since<${from} ORDER BY since DESC LIMIT 1)
        UNION ALL SELECT since,document FROM "StatisticPolicy" WHERE kind='crew-directory' AND since>=${from} AND since<${end}
      ) SELECT DISTINCT ON (crew.key) crew.key AS id,crew.value->>'employer' AS employer,crew.value->'members' AS members
        FROM history CROSS JOIN LATERAL jsonb_each(document) crew ORDER BY crew.key,since DESC` : [],
      this.db.statisticCoverage.findUniqueOrThrow({where:{id:1}}),
      this.db.statisticImport.count({where:{done:false}})
    ]);
    const names = new Map(accounts.map(a => [a.id,a.account.displayName || a.displayName || a.id]));
    if (q.view === 'account' && !names.has(q.runtimeBindingId!)) throw fail(404,'Account unavailable.');
    const crews = registry.crews.map(c => ({ id:c.id, label:names.get(c.employerBindingId) ?? c.employerBindingId,
      members:[c.employerBindingId,...c.workers.map(w=>w.bindingId)].map(id=>names.get(id) ?? id) }));
    const currentCrewIds = new Set(crews.map(c => c.id));
    for (const former of historicalCrews) {
      if (currentCrewIds.has(former.id)) continue;
      crews.push({ id: former.id, label: (names.get(former.employer) ?? former.employer) + ' (former)',
        members: [former.employer, ...former.members].map(id => names.get(id) ?? id) });
    }
    if (q.view === 'crew' && !crews.some(c=>c.id===q.crewId)) throw fail(404,'Crew unavailable.');
    const [fixture] = q.view === 'account' ? await this.db.$queryRaw<{dedicated:boolean}[]>`SELECT
      wabp_stats_traffic(${q.runtimeBindingId!},'',NULL,${now}::timestamp)='fixture' AS dedicated` : [];
    const base = { scope,traffic:q.traffic,hour:{gte:from,lt:end} };
    const [counts, groupRows, activeGroups, commandRows, trend] = await Promise.all([
      this.db.statisticHour.groupBy({by:['metric'],where:base,_sum:{count:true,millis:true}}),
      this.db.statisticHour.groupBy({by:['room'],where:{...base,metric:'messages',room:{not:''}},_sum:{count:true},
        orderBy:[{_sum:{count:'desc'}},{room:'asc'}],take:10}),
      this.db.$queryRaw<{n:number}[]>`SELECT count(DISTINCT room)::integer AS n FROM "StatisticHour"
        WHERE scope=${scope} AND traffic=${q.traffic} AND hour>=${from} AND hour<${end} AND metric='messages' AND room<>''`,
      this.db.statisticHour.groupBy({by:['detail','metric'],where:{...base,metric:{startsWith:'command.'}},_sum:{count:true},
        orderBy:[{_sum:{count:'desc'}},{detail:'asc'}],take:50}),
      this.db.$queryRaw<{at:Date;messages:bigint;sent:bigint;failed:bigint}[]>`SELECT date_trunc(${q.range==='24h'?'hour':'day'},hour) at,
        coalesce(sum(count) FILTER(WHERE metric='messages'),0)::bigint messages,
        coalesce(sum(count) FILTER(WHERE metric='sent'),0)::bigint sent,
        coalesce(sum(count) FILTER(WHERE metric='failed'),0)::bigint failed
        FROM "StatisticHour" WHERE scope=${scope} AND traffic=${q.traffic} AND hour>=${from} AND hour<${end}
        GROUP BY 1 ORDER BY 1`
    ]);
    const labels = await this.db.groupRegistry.findMany({where:{chatId:{in:groupRows.map(g=>g.room)},
      ...(q.view==='account'?{runtimeBindingId:q.runtimeBindingId!}:{})},select:{chatId:true,displayName:true},orderBy:{id:'asc'}});
    const groupNames = new Map(labels.map(g=>[g.chatId,g.displayName]));
    const sent = counts.find(c=>c.metric==='sent')?._sum;
    return { scope,traffic:q.traffic,from:from.toISOString(),started:coverage.started.toISOString(),
      historicalFrom:new Date(coverage.started.getTime()-720*HOUR).toISOString(),importing:importCount>0,
      dedicated:fixture?.dedicated ?? false,canAggregate,crews,averageSendMs:sent?.count?Number(sent.millis)/Number(sent.count):null,
      totals:Object.fromEntries(counts.map(c=>[c.metric,Number(c._sum.count)])),activeGroups:activeGroups[0]?.n ?? 0,
      groups:groupRows.map(g=>({id:g.room,label:groupNames.get(g.room) || g.room,count:Number(g._sum.count)})),
      commands:commandRows.map(c=>({name:c.detail,outcome:c.metric.slice(8),count:Number(c._sum.count)})),
      series:trend.map(t=>({at:t.at.toISOString(),messages:Number(t.messages),sent:Number(t.sent),failed:Number(t.failed)})) };
  }
}
