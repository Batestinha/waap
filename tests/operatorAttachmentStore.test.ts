import { createHash } from 'node:crypto';
import { readFile,rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { cleanupOperatorAttachments,storeOperatorAttachment } from '../src/platform/operatorConsole/operatorAttachmentStore';
const files:string[]=[];
afterEach(async()=>{await Promise.all(files.splice(0).map(file=>rm(file,{force:true})));});
function database(){const rows=new Map<string,Record<string,unknown>>();return {operatorConsoleAttachment:{findMany:vi.fn(async()=>[]),create:vi.fn(async({data}:{data:Record<string,unknown>})=>{files.push(String(data.path));rows.set(String(data.id),data);return data;}),update:vi.fn(async({where,data}:{where:{id:string};data:Record<string,unknown>})=>{const row={...rows.get(where.id),...data};rows.set(where.id,row);return row;}),delete:vi.fn()},outboxMessage:{findFirst:vi.fn(async()=>null)}};}
describe('operator attachment lifecycle',()=>{
 it('streams an account-bound opaque attachment and records its actual hash',async()=>{
  const db=database();const bytes=Buffer.from('attachment content');
  const result=await storeOperatorAttachment(db as never,'runtime-a',Readable.from(bytes),'../../picture.png','image/png');
  expect(result.filename).toBe('picture.png');expect(result.sizeBytes).toBe(bytes.length);
  const data={...db.operatorConsoleAttachment.create.mock.calls[0]![0].data,...db.operatorConsoleAttachment.update.mock.calls[0]![0].data};
  expect(data.runtimeBindingId).toBe('runtime-a');expect(data.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(result).not.toHaveProperty('path');expect(await readFile(String(data.path))).toEqual(bytes);
 });
 it('does not persist empty or failed uploads',async()=>{
  const db=database();await expect(storeOperatorAttachment(db as never,'runtime-a',Readable.from([]),'empty','text/plain')).rejects.toThrow('non-empty');
  expect(db.operatorConsoleAttachment.update).not.toHaveBeenCalled();expect(db.operatorConsoleAttachment.delete).toHaveBeenCalled();
 });
 it('retains expired attachments referenced by queued sends',async()=>{
  const db=database();const result=await storeOperatorAttachment(db as never,'runtime-a',Readable.from('pending'),'pending','text/plain');
  const row=db.operatorConsoleAttachment.create.mock.calls[0]![0].data;
  db.operatorConsoleAttachment.findMany.mockResolvedValue([row] as never);
  db.outboxMessage.findFirst.mockResolvedValue({id:'pending-send'} as never);
  await cleanupOperatorAttachments(db as never);
  expect(db.operatorConsoleAttachment.delete).not.toHaveBeenCalled();expect(await readFile(String(row.path),'utf8')).toBe('pending');expect(result.id).toBeTruthy();
 });
});
