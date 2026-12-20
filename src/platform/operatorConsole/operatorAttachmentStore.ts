import { conformStickerForPack } from '../transport/stickerPackConformance';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, rm, rename, stat, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import type { PrismaClient } from '@prisma/client';
import { OPERATOR_ATTACHMENT_TTL_MS } from './composerStickerRetention';

export const OPERATOR_UPLOAD_LIMIT = 100 * 1024 * 1024;
export async function storeOperatorAttachment(db:PrismaClient, runtimeBindingId:string, stream:Readable, filename:string, mimeType:string, convertVoice=false, asSticker=false, durable=false) {
  await cleanupOperatorAttachments(db);
  const id = randomUUID();
  const root = path.resolve('tmp/operator-uploads');
  await mkdir(root,{recursive:true,mode:0o700});
  const destination = path.join(root,id);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const counter = new Transform({transform(chunk:Buffer,_encoding,done) {
    sizeBytes += chunk.length;
    if(sizeBytes > OPERATOR_UPLOAD_LIMIT) return done(Object.assign(new Error('Attachment exceeds 100 MiB.'),{statusCode:413}));
    hash.update(chunk);done(null,chunk);
  }});
  const expiresAt=durable ? new Date('2099-01-01T00:00:00.000Z') : new Date(Date.now()+OPERATOR_ATTACHMENT_TTL_MS);
  await db.operatorConsoleAttachment.create({data:{id,runtimeBindingId,path:destination,filename:path.basename(filename).slice(0,255),mimeType,sizeBytes:0,sha256:'',expiresAt}});
  try {
    await pipeline(stream,counter,createWriteStream(destination,{flags:'wx',mode:0o600}));
    if(!sizeBytes) throw new Error('Choose a non-empty attachment.');
    if(convertVoice) {
      if(!mimeType.startsWith('audio/'))throw new Error('Voice recording must be audio.');
      await promisify(execFile)('ffmpeg',['-nostdin','-v','error','-i',destination,'-vn','-c:a','libopus','-b:a','32k','-f','ogg',`${destination}.ogg`],{timeout:60000,maxBuffer:65536});
      await rename(`${destination}.ogg`,destination);mimeType='audio/ogg';filename='voice-note.ogg';
      sizeBytes=(await stat(destination)).size;
    }
    if(asSticker) {
      if(!mimeType.startsWith('image/') || sizeBytes > 16*1024*1024)throw Object.assign(new Error('Choose an image of at most 16 MiB for a sticker.'),{statusCode:413});
      let sticker = await conformStickerForPack(await readFile(destination));
      // Conformance can pass through an image that already fits the dimensions and size.
      if (sticker.buffer.toString('latin1', 0, 4) !== 'RIFF' || sticker.buffer.toString('latin1', 8, 12) !== 'WEBP') {
        const webp = await sharp(sticker.buffer, { animated: true }).webp().toBuffer();
        sticker = await conformStickerForPack(webp);
      }
      if (!sticker.withinLimit) throw new Error('This image cannot fit WhatsApp sticker limits.');
      await writeFile(destination, sticker.buffer);
      sizeBytes = sticker.buffer.length;
      mimeType = 'image/webp';
      filename = `${path.parse(path.basename(filename)).name}.webp`;
    }
    const finalHash = createHash('sha256');for await(const chunk of createReadStream(destination))finalHash.update(chunk);
    const row = await db.operatorConsoleAttachment.update({where:{id},data:{filename:path.basename(filename).slice(0,255),mimeType,sizeBytes,sha256:finalHash.digest('hex')}});
    return { id:row.id,filename:row.filename,mimeType:row.mimeType,sizeBytes:row.sizeBytes,expiresAt:row.expiresAt };
  } catch(error) { await rm(destination,{force:true});await rm(`${destination}.ogg`,{force:true});await db.operatorConsoleAttachment.delete({where:{id}});throw error; }
}

const PREVIEW_TYPES = new Set([
  'image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/ogg', 'audio/webm', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/aac', 'audio/opus'
]);

/** Inline only for types a preview can draw. Anything else is a download, so a stored document cannot render as a page on this origin. */
export function operatorAttachmentResponse(mimeType: string, filename: string): { mimeType: string; disposition: string } {
  const safeName = filename.replace(/[^\w.\- ()]+/g, '_').slice(0, 180) || 'attachment';
  const inline = PREVIEW_TYPES.has(mimeType);
  return {
    mimeType: inline ? mimeType : 'application/octet-stream',
    disposition: `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`
  };
}

export async function openOperatorAttachment(db: PrismaClient, runtimeBindingId: string, id: string): Promise<{ stream: ReadStream; mimeType: string; filename: string; sizeBytes: number }> {
  const unavailable = () => Object.assign(new Error('Attachment is unavailable.'), { statusCode: 404 });
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw unavailable();
  const row = await db.operatorConsoleAttachment.findFirst({
    where: { id, runtimeBindingId, sizeBytes: { gt: 0 }, expiresAt: { gt: new Date() } }
  });
  const expected = path.join(path.resolve('tmp/operator-uploads'), id);
  if (!row || row.path !== expected) throw unavailable();
  try {
    await stat(expected);
  } catch {
    throw unavailable();
  }
  return { stream: createReadStream(expected), mimeType: row.mimeType, filename: row.filename, sizeBytes: row.sizeBytes };
}

export async function cleanupOperatorAttachments(db:PrismaClient) {
  const cutoff = new Date();
  const expired = await db.operatorConsoleAttachment.findMany({where:{expiresAt:{lt:cutoff}},take:100,orderBy:{expiresAt:'asc'}});
  const root = path.resolve('tmp/operator-uploads');
  for(const row of expired) {
    if(await db.outboxMessage.findFirst({where:{runtimeBindingId:row.runtimeBindingId,status:{in:['PENDING','RETRYING']},OR:[{payloadJson:{path:['content','attachmentId'],equals:row.id}},{payloadJson:{path:['content','attachmentIds'],array_contains:[row.id]}}]},select:{id:true}}))continue;
    if(row.path !== path.join(root,row.id) || !/^[a-f0-9-]{36}$/i.test(row.id))continue;
    await db.$transaction(async tx => {
      // Recheck the expiry after inspecting the outbox in case an accepted send extended it.
      const removed = await tx.operatorConsoleAttachment.deleteMany({ where: { id: row.id, expiresAt: { lt: cutoff } } });
      if (!removed.count) return;
      await rm(row.path,{force:true});
      await rm(`${row.path}.ogg`,{force:true});
    });
  }
}
