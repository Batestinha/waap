import {describe,it,expect,vi} from 'vitest';
import {PrismaClient} from '@prisma/client';
import {DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY as policy} from '../src/platform/transport/groupControlGovernor';
import {scheduleRead,drainRead,delay,cancelPendingRead} from '../src/runtime/accountRuntime/crewReads';

it('draws independent initial and subsequent delays inside configured ranges',()=>{
  expect([true,false].map(first=>[delay(policy,first,()=>0),delay(policy,first,()=>0.999999)])).toEqual([[1000,3000],[3000,12000]]);
});

describe.skipIf(!process.env.CREW_READ_TEST_DATABASE)('isolated PostgreSQL crew read queue',()=>{
  it('coalesces repeated requests and spaces concurrent workers from actual completion',async()=>{
    const db=new PrismaClient({datasourceUrl:process.env.CREW_READ_TEST_DATABASE!});
    const group='random-'+crypto.randomUUID()+'@g.us';
    const send=vi.fn(async()=>{});
    const clock=vi.spyOn(Date,'now').mockReturnValue(100000);
    const worker=(id:string)=>drainRead(db,id,async()=>policy,send);
    try {
      vi.spyOn(db.groupRegistry,'findFirst').mockResolvedValue({id:'group'} as never);
      await scheduleRead(db,group,'c',policy,true);
      await cancelPendingRead(db,group,'c');
      await Promise.all(['a','b','a'].map(id=>scheduleRead(db,group,id,policy,true)));
      await Promise.all(['a','b'].map(worker));
      expect(send).not.toHaveBeenCalled();
      clock.mockReturnValue(104000);
      await Promise.all(['a','b','a','b'].map(worker));
      expect(send).toHaveBeenCalledTimes(1);
      const row=await db.chatReadQueue.findUniqueOrThrow({where:{chatId:group}});
      expect(Number(row.due)).toBeGreaterThanOrEqual(107000);
      clock.mockReturnValue(Number(row.due));
      await Promise.all(['a','b'].map(worker));
      expect(send).toHaveBeenCalledTimes(2);
      expect((await db.chatReadQueue.findUniqueOrThrow({where:{chatId:group}})).state).toMatchObject({pending:[]});
    } finally {
      vi.restoreAllMocks();
      await db.chatReadQueue.deleteMany({where:{chatId:group}});
      await db.$disconnect();
    }
  });
});

describe('automatic group receipt admission', () => {
  it('queues an enrolled observer, respecting the unit switch, exclusion and current crew', async () => {
    const group = { enrollmentStatus: 'ENROLLED', managementMode: 'OBSERVE', standsAside: false };
    const authority = { groupReadReceipts: true, crewId: 'crew', specialists: [] };
    const row = { state: { pending: [], after: 0 }, due: 0n, lease: null };
    const db = {
      groupRegistry: { findFirst: async () => group },
      unitChat: { findUnique: async () => ({ unitId: 'unit' }) },
      unitAuthority: { findUnique: async () => authority },
      bot: { findMany: async () => [{ account: { runtimeBinding: { id: 'observer' } } }] },
      $transaction: async (run: (tx: unknown) => Promise<void>) => run({
        $executeRaw: async () => 0,
        $queryRaw: async () => [row],
        chatReadQueue: { update: async () => undefined }
      })
    } as unknown as PrismaClient;
    const schedule = (id = 'observer') => scheduleRead(db, 'group@g.us', id, policy, false);
    await schedule('outsider');
    group.standsAside = true;
    await schedule();
    group.standsAside = false;
    authority.groupReadReceipts = false;
    await schedule();
    expect(row.state.pending).toEqual([]);
    authority.groupReadReceipts = true;
    await schedule();
    expect(row.state.pending).toMatchObject([{ binding: 'observer', unit: 'unit', manual: false }]);
  });
});
