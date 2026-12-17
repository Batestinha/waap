import { useEffect, useState } from 'react';
import { ConversationAvatar } from '../pages/whatsapp/conversationDirectory';
import { z } from 'zod';
import { api } from '../api/client';

// Optional presentation hints. The table still supplies all text and validated actions
// on consoles that only understand the standard console-view.v1 blocks.
const unit = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(4000),
  kind: z.enum(['group', 'community']),
});
export const directorySchema = z.object({
  search: z.string().min(1).max(120),
  rows: z.array(z.object({
    id: z.string().min(1).max(4000),
    units: z.array(unit).max(500),
  })).max(500),
});
export type Directory = z.infer<typeof directorySchema>;

// Use the console's read-only cache, with the normal group/community icon on a miss.
export function useDirectoryPhotos(directory: Directory | undefined, runtimeBindingId: string) {
  const ids = JSON.stringify([...new Set(directory?.rows.flatMap(row => row.units.map(item => item.id)))]);
  const [cache, setCache] = useState<{ runtime: string; photos: Map<string, string> }>();
  useEffect(() => {
    if (!runtimeBindingId || ids === '[]') return;
    const controller = new AbortController();
    async function read() {
      const chats: string[] = JSON.parse(ids);
      const photos = new Map<string, string>();
      for (let offset = 0; offset < chats.length; offset += 80) {
        const response = await api<{ result: Array<{ id: string; avatarDataUrl?: string }> }>(
          '/api/v1/operator-console/actions/crew.inbox.avatars', {
            method: 'POST', signal: controller.signal,
            bodyJson: { crewId: runtimeBindingId, chatIds: chats.slice(offset, offset + 80) }
          });
        for (const chat of response.result) {
          if (chat.avatarDataUrl) photos.set(chat.id, chat.avatarDataUrl);
        }
      }
      if (!controller.signal.aborted) setCache({ runtime: runtimeBindingId, photos });
    }
    void read().catch(() => undefined);
    return () => controller.abort();
  }, [ids, runtimeBindingId]);
  return cache?.runtime === runtimeBindingId ? cache.photos : undefined;
}

export function DirectoryUnits({ units, photos }: {
  units: Array<z.infer<typeof unit>>;
  photos: Map<string, string> | undefined;
}) {
  return <div className="view-directory-units">{units.map(item =>
    <span key={item.id} className="view-directory-unit">
      <ConversationAvatar size={24} kind={item.kind} label={item.name} src={photos?.get(item.id)} />
      <span>{item.name}</span>
      <span className="view-directory-kind">{item.kind === 'community' ? 'Community' : 'Group'}</span>
    </span>)}</div>;
}
