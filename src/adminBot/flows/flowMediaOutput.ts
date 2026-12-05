import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { PluginMediaStore } from '../../../packages/plugin-sdk/src/media-store';
import { flowOutputSchema, type FlowOutput } from '../../../packages/plugin-sdk/src/flow-output';
import type { OutboundSendResult, TransportAdapter } from '../../platform/transport/transportTypes';
import {
  executeNativeOnce,
  readNativeOperation
} from '../../platform/operatorConsole/nativeOperationReceipt';
import { nativeOperationEnabled } from '../../platform/whatsappControls/nativeCapabilityCatalog';

export type FlowMediaStores = { forPlugin(pluginId: string): PluginMediaStore };

export async function sendFlowOutput(input: {
  db: PrismaClient;
  binding: string;
  key: string;
  chatId: string;
  owner: string;
  output: FlowOutput;
  transport: TransportAdapter;
  stores?: FlowMediaStores | undefined;
}): Promise<void> {
  const { db, binding, key, chatId, transport, owner } = input;
  const output = flowOutputSchema.parse(input.output);
  const part = async (id: string, fingerprint: unknown, send: () => Promise<OutboundSendResult>) => {
    const saved = (await executeNativeOnce(
      db,
      binding,
      key + '/' + id,
      { owner, chatId, fingerprint },
      async () => {
        const result = await send();
        if (!result.messageId) throw new Error('Missing flow output message receipt.');
        return { messageId: result.messageId };
      },
      (result) => ({ messageId: (result as { messageId: string }).messageId })
    )) as { result?: { messageId: string } };
    if (!saved.result?.messageId) throw new Error('Flow output requires reconciliation.');
  };
  if (output.kind === 'table') {
    const text = output.rows.map((row) => row.join(' | ')).join('\n');
    await part('table', text, () =>
      transport.sendText(chatId, text, { idempotencyKey: key, requiredRemoteChatId: chatId })
    );
    return;
  }
  const store = input.stores?.forPlugin(owner);
  const send = transport.sendNativeAlbumPart?.bind(transport);
  if (!store || !send || !nativeOperationEnabled(binding, 'flow', 'album'))
    throw new Error('Album delivery is unavailable for this binding.');
  const read = async (id: string) => {
    const file = await store.read(id);
    if (
      !file ||
      file.media.pluginId !== owner ||
      file.media.sizeBytes !== file.buffer.length ||
      file.buffer.length > 8 * 1024 * 1024 ||
      !['image/jpeg', 'image/png', 'video/mp4'].includes(file.media.mimeType) ||
      createHash('sha256').update(file.buffer).digest('hex') !== file.media.sha256
    )
      throw new Error('Staged album item is unavailable.');
    return file;
  };
  const manifestKey = key + '/manifest';
  const manifestSchema = z.array(
    z.object({ id: z.string(), sha256: z.string(), mimeType: z.string(), filename: z.string() })
  );
  const savedManifest = await readNativeOperation(db, binding, manifestKey);
  let files = savedManifest?.complete ? manifestSchema.parse(savedManifest.result) : undefined;
  if (!files) {
    const staged = [];
    for (const id of output.mediaIds) staged.push((await read(id)).media);
    const checked = manifestSchema.parse(staged);
    const claimed = (await executeNativeOnce(
      db,
      binding,
      manifestKey,
      { owner, chatId, ids: output.mediaIds },
      async () => checked,
      (result) => manifestSchema.parse(result)
    )) as { result?: unknown };
    if (!claimed.result) throw new Error('Album manifest requires reconciliation.');
    files = manifestSchema.parse(claimed.result);
  }
  if (files.length !== output.mediaIds.length || files.some((file, i) => file.id !== output.mediaIds[i]))
    throw new Error('Staged album references changed.');
  const videos = files.filter((file) => file.mimeType === 'video/mp4').length;
  if (
    videos &&
    !nativeOperationEnabled(binding, 'flow', videos === files.length ? 'album.video' : 'album.mixed')
  )
    throw new Error('This album media combination is unqualified.');
  await part(
    'parent',
    files.map((file) => file.sha256),
    () => send(chatId, key, { kind: 'parent', images: files.length - videos, videos })
  );
  for (const [index, file] of files.entries()) {
    await part(String(index), file.sha256, async () => {
      const current = await read(file.id);
      if (current.media.sha256 !== file.sha256 || current.media.mimeType !== file.mimeType)
        throw new Error('Staged album item changed.');
      return send(chatId, key, {
        kind: 'item',
        index,
        filename: file.filename,
        mimeType: file.mimeType,
        buffer: current.buffer
      });
    });
  }
}
