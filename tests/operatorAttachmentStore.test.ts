import { createHash } from 'node:crypto';
import { readFile,rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { afterEach,describe,expect,it,vi } from 'vitest';
import { cleanupOperatorAttachments,openOperatorAttachment,operatorAttachmentResponse,storeOperatorAttachment } from '../src/platform/operatorConsole/operatorAttachmentStore';
import { PACK_MAX_ANIMATED_BYTES, PACK_MAX_STILL_BYTES, PACK_STICKER_DIMENSION } from '../src/platform/transport/stickerPackConformance';
const files:string[]=[];
afterEach(async()=>{await Promise.all(files.splice(0).map(file=>rm(file,{force:true})));});
function database(){const rows=new Map<string,Record<string,unknown>>();return {operatorConsoleAttachment:{findMany:vi.fn(async()=>[]),findFirst:vi.fn(async (_query: { where: { id: string; runtimeBindingId: string } }): Promise<Record<string, unknown> | null> => null),create:vi.fn(async({data}:{data:Record<string,unknown>})=>{files.push(String(data.path));rows.set(String(data.id),data);return data;}),update:vi.fn(async({where,data}:{where:{id:string};data:Record<string,unknown>})=>{const row={...rows.get(where.id),...data};rows.set(where.id,row);return row;}),delete:vi.fn()},outboxMessage:{findFirst:vi.fn(async()=>null)}};}
describe('operator attachment lifecycle',()=>{
 it('streams an account-bound opaque attachment and records its actual hash',async()=>{
  const db=database();const bytes=Buffer.from('attachment content');
  const result=await storeOperatorAttachment(db as never,'runtime-a',Readable.from(bytes),'../../picture.png','image/png');
  expect(result.filename).toBe('picture.png');expect(result.sizeBytes).toBe(bytes.length);
  const data={...db.operatorConsoleAttachment.create.mock.calls[0]![0].data,...db.operatorConsoleAttachment.update.mock.calls[0]![0].data};
  expect(data.runtimeBindingId).toBe('runtime-a');expect(data.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(result).not.toHaveProperty('path');expect(await readFile(String(data.path))).toEqual(bytes);
 });
 const frame = (background: string) => sharp({ create: {
  width: PACK_STICKER_DIMENSION, height: PACK_STICKER_DIMENSION, channels: 4, background
 } });
 it.each([
  {
   name: 'transparent PNG declared as WebP', filename: 'e2e.webp', mimeType: 'image/webp',
   make: () => frame('#dc543880').png().toBuffer(), pages: 1, keepBytes: false
  },
  {
   name: 'JPEG', filename: 'trail.jpg', mimeType: 'image/jpeg',
   make: () => frame('#427f65').jpeg().toBuffer(), pages: 1, keepBytes: false
  },
  {
   name: 'still WebP declared as PNG', filename: 'still.png', mimeType: 'image/png',
   make: () => frame('#427f6580').webp().toBuffer(), pages: 1, keepBytes: true
  },
  {
   name: 'animated WebP', filename: 'animation.webp', mimeType: 'image/webp',
   make: async () => sharp([
    await frame('#427f6580').png().toBuffer(), await frame('#dc543880').png().toBuffer()
   ], { join: { animated: true } }).webp({ delay: [100, 200], loop: 0 }).toBuffer(),
   pages: 2, keepBytes: true
  }
 ])('stores $name as a WhatsApp-compliant WebP sticker', async ({ filename, mimeType, make, pages, keepBytes }) => {
  const db = database();
  const input = await make();
  const limit = pages > 1 ? PACK_MAX_ANIMATED_BYTES : PACK_MAX_STILL_BYTES;
  expect(input.length).toBeLessThanOrEqual(limit);
  const result = await storeOperatorAttachment(db as never, 'runtime-a', Readable.from(input), filename, mimeType, false, true);
  const storedPath = db.operatorConsoleAttachment.create.mock.calls[0]![0].data.path;
  const stored = await readFile(String(storedPath));

  expect(stored.toString('ascii', 0, 4)).toBe('RIFF');
  expect(stored.toString('ascii', 8, 12)).toBe('WEBP');
  expect(result).toMatchObject({ filename: filename.replace(/\.[^.]+$/, '.webp'), mimeType: 'image/webp', sizeBytes: stored.length });
  expect(stored.length).toBeLessThanOrEqual(limit);
  const image = sharp(stored, { animated: true });
  const metadata = await image.metadata();
  expect([metadata.width, metadata.pageHeight ?? metadata.height, metadata.pages ?? 1])
   .toEqual([PACK_STICKER_DIMENSION, PACK_STICKER_DIMENSION, pages]);
  if (filename === 'e2e.webp') {
   const { channels } = await image.stats();
   expect(channels[3]).toMatchObject({ min: 128, max: 128 });
  }
  if (keepBytes) expect(stored.equals(input)).toBe(true);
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
 it('rechecks expiry before removing an attachment that a send may have retained', async () => {
  const db = database();
  const stored = await storeOperatorAttachment(db as never, 'runtime-a', Readable.from('sticker'), 'trail.webp', 'image/webp');
  const row = db.operatorConsoleAttachment.create.mock.calls[0]![0].data;
  db.operatorConsoleAttachment.findMany.mockResolvedValue([{ ...row, expiresAt: new Date(0) }] as never);
  const tx = { operatorConsoleAttachment: { deleteMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }) } };
  const cleanupDb = { ...db, $transaction: async (run: (client: typeof tx) => Promise<void>) => run(tx) };

  await cleanupOperatorAttachments(cleanupDb as never);
  expect(tx.operatorConsoleAttachment.deleteMany).toHaveBeenCalledWith({
    where: { id: stored.id, expiresAt: { lt: expect.any(Date) } },
  });
  expect(await readFile(String(row.path), 'utf8')).toBe('sticker');
  await cleanupOperatorAttachments(cleanupDb as never);
  await expect(readFile(String(row.path))).rejects.toMatchObject({ code: 'ENOENT' });
 });
 it('opens only the owning account file inside the upload directory', async () => {
  const db = database();
  const bytes = Buffer.from('webp');
  const stored = await storeOperatorAttachment(db as never, 'runtime-a', Readable.from(bytes), 'favorite-sticker.webp', 'image/webp');
  const record = { ...db.operatorConsoleAttachment.create.mock.calls[0]![0].data, ...db.operatorConsoleAttachment.update.mock.calls[0]![0].data };
  db.operatorConsoleAttachment.findFirst.mockImplementation(async ({ where }: { where: { id: string; runtimeBindingId: string } }) => where.id === stored.id && where.runtimeBindingId === record.runtimeBindingId ? record : null);
  const opened = await openOperatorAttachment(db as never, 'runtime-a', stored.id);
  opened.stream.destroy();
  expect(opened.mimeType).toBe('image/webp');
  expect(opened.filename).toBe('favorite-sticker.webp');
  await expect(openOperatorAttachment(db as never, 'runtime-b', stored.id)).rejects.toThrow('unavailable');
  db.operatorConsoleAttachment.findFirst.mockResolvedValueOnce({ ...record, path: '/tmp/elsewhere' });
  await expect(openOperatorAttachment(db as never, 'runtime-a', stored.id)).rejects.toThrow('unavailable');
 });
 it('keeps a document from rendering on the console origin', () => {
  expect(operatorAttachmentResponse('image/webp', 'favorite-sticker.webp')).toMatchObject({ mimeType: 'image/webp', disposition: 'inline; filename="favorite-sticker.webp"' });
  expect(operatorAttachmentResponse('text/html', 'page.html').mimeType).toBe('application/octet-stream');
  expect(operatorAttachmentResponse('image/svg+xml', 'mark.svg').disposition.startsWith('attachment;')).toBe(true);
 });
});
