import { communityDirectoryResultSchema } from '../../../packages/plugin-sdk/src/console-extensions';

export type DirectorySection = { id: string; label: string; labelPt?: string; order: number };
export type DirectoryRead = (unitId: string, rootId: string, chatIds: string[]) => Promise<unknown>;

/** A failed contribution cannot hide rows, add chats, or make the underlying directory unavailable. */
export async function directoryAssignments(read: DirectoryRead | undefined, unitId: string, rootId: string, chatIds: string[]) {
  const result = new Map<string, DirectorySection>();
  if (!read || !chatIds.length) return result;
  const allowed = new Set(chatIds);
  allowed.delete(rootId);
  try {
    const ids = [...allowed];
    for (let start = 0; start < ids.length; start += 1000) {
      const batch = ids.slice(start, start + 1000);
      const remaining = new Set(batch);
      const { sections } = communityDirectoryResultSchema.parse(await read(unitId, rootId, batch));
      for (const [order, section] of sections.entries()) {
        const { id, label, labelPt } = section;
        for (const chatId of section.chatIds) if (remaining.delete(chatId)) {
          result.set(chatId, { id, label, order: section.order ?? order, ...(labelPt ? { labelPt } : {}) });
        }
      }
    }
  } catch { result.clear(); }
  return result;
}
