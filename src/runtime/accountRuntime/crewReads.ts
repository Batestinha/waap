import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { GroupControlGovernorPolicy as Policy } from '../../platform/transport/groupControlGovernor';
import { serving } from '../../platform/governance/units/authority';

type Request = { binding: string; manual: boolean; unit: string; version: string; retry: number; failures: number };
type State = { pending: Request[]; after: number };
export function delay(policy: Policy, first: boolean, random = Math.random) {
  const min = first ? policy.firstReaderMinMs : policy.nextReaderMinMs;
  const max = first ? policy.firstReaderMaxMs : policy.nextReaderMaxMs;
  return min + Math.floor(random() * (max - min + 1));
}

// Serialize edits to a chat, never hold a transaction open during transport I/O.
async function edit<T>(db: PrismaClient, chatId: string, change: (state: State, row: { due: bigint; lease: string | null }) => T) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`INSERT INTO "ChatReadQueue" ("chatId", state, due) VALUES (${chatId}, '{"pending":[],"after":0}',0) ON CONFLICT DO NOTHING`;
    const [row] = await tx.$queryRaw<Array<{state:State;due:bigint;lease:string|null}>>`SELECT * FROM "ChatReadQueue" WHERE "chatId"=${chatId} FOR UPDATE`;
    if (!row) throw Error('Read queue unavailable');
    const value = change(row.state, row);
    await tx.chatReadQueue.update({where:{chatId},data:{state:row.state,due:row.due,lease:row.lease}});
    return value;
  });
}

async function eligible(db: PrismaClient, chatId:string, binding:string, manual:boolean) {
  const group = await db.groupRegistry.findFirst({where:{chatId,runtimeBindingId:binding,whatsAppDeparture:null,
    enrollmentStatus:{not:'LEFT'}},select:{id:true,standsAside:true,enrollmentStatus:true}});
  if (!group) return;
  const link = await db.unitChat.findUnique({where:{chatId}});
  if (manual) return link?.unitId ?? '';
  if (!link || group.standsAside || group.enrollmentStatus !== 'ENROLLED') return;
  const pool = await serving(db,link.unitId);
  if (pool?.owner.groupReadReceipts && pool.members.some(m=>m.bindingId===binding)) return link.unitId;
}

export async function scheduleRead(db:PrismaClient, chatId:string, binding:string, policy:Policy, manual:boolean) {
  const unit = await eligible(db,chatId,binding,manual);
  if (unit===undefined) {
    if (manual) throw Error('Group membership unavailable');
    return;
  }
  await edit(db,chatId,(state,row)=>{
    const prior = state.pending.find(r=>r.binding===binding);
    if (prior) {
      prior.manual ||= manual;
      prior.version=randomUUID();
      prior.unit=unit;
      return;
    }
    const now=Date.now();
    if (!state.pending.length && !row.lease) row.due=BigInt(Math.max(state.after,now+delay(policy,true)));
    const index=Math.floor(Math.random()*(state.pending.length+1));
    state.pending.splice(index,0,{binding,unit,manual,version:randomUUID(),retry:0,failures:0});
  });
}

export async function cancelPendingRead(db: PrismaClient, chatId: string, binding: string) {
  await edit(db, chatId, (state, row) => {
    state.pending = state.pending.filter(job => job.binding !== binding);
    if (!row.lease && !state.pending.length) row.due = BigInt(Number.MAX_SAFE_INTEGER);
  });
}

export async function drainRead(db:PrismaClient, binding:string, policy:()=>Promise<Policy>, dispatch:(chat:string)=>Promise<void>) {
  const now=Date.now();
  // A stopped reader yields its turn after a grace period.
  const [next]=await db.$queryRaw<Array<{chatId:string}>>`SELECT "chatId" FROM "ChatReadQueue"
    WHERE due<=${now} AND EXISTS (SELECT 1 FROM jsonb_array_elements(state->'pending') r
      WHERE r->>'binding'=${binding} AND (r->>'retry')::bigint<=${now})
    AND (state->'pending'->0->>'binding'=${binding} OR due<=${now-15000} OR (state->'pending'->0->>'retry')::bigint>${now})
    ORDER BY due LIMIT 1`;
  if(!next) return;
  const {chatId}=next;
  const limits=await policy();
  const token=randomUUID();
  const job=await edit(db,chatId,(s,row)=>{
    if(Number(row.due)>now || s.after>now) return;
    const task=s.pending.find(r=>r.binding===binding && r.retry<=now);
    if (!task) return;
    row.lease=token;
    row.due=BigInt(Date.now()+120000);
    return {...task};
  });
  if(!job) return;
  let success=false;
  try {
    if(await eligible(db,chatId,binding,job.manual)===job.unit) await dispatch(chatId);
    success=true;
  } finally {
    await edit(db,chatId,(s,row)=>{
      if(row.lease!==token) return;
      row.lease=null;
      const task=s.pending.find(r=>r.binding===binding);
      if(task && task.version===job.version){
        s.pending=s.pending.filter(r=>r!==task);
        if(!success && ++task.failures<6){
          task.retry=Date.now()+Math.min(600000,15000*2**task.failures);
          s.pending.push(task);
        }
      }
      s.after=Date.now()+delay(limits,false);
      row.due=BigInt(s.pending.length ? Math.max(s.after,Math.min(...s.pending.map(r=>r.retry))) : Number.MAX_SAFE_INTEGER);
    });
  }
}
