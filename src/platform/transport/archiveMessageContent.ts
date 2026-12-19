import { z } from 'zod';
import { messagePreviewLimits } from '../whatsappControls/messagePreviewUrl';

const maxThumbnailBytes = 32 * 1024;
const fits = (value: string, limit: number) => Buffer.byteLength(value) <= limit;

export const archiveLinkPreviewSchema = z.object({
  url: z.string().max(messagePreviewLimits.url).refine(value => {
    if (!/^https?:\/\//i.test(value) || /[\s\\\x00-\x1f\x7f]/u.test(value) || !fits(value, messagePreviewLimits.url)) return false;
    try {
      const url = new URL(value);
      return Boolean(url.hostname && !url.username && !url.password);
    } catch { return false; }
  }),
  title: z.string().max(messagePreviewLimits.title).refine(value => fits(value, messagePreviewLimits.title)),
  description: z.string().max(messagePreviewLimits.description).refine(value => fits(value, messagePreviewLimits.description)),
  thumbnailJpeg: z.string().max(Math.ceil(maxThumbnailBytes / 3) * 4).refine(value =>
    /^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value) && Buffer.from(value, 'base64').length <= maxThumbnailBytes
  ).optional().catch(undefined)
});

export const archiveMessageContentSchema = z.object({
  forwarded: z.boolean().optional(),
  forwardingScore: z.number().int().min(0).max(0xffffffff).optional(),
  linkPreview: archiveLinkPreviewSchema.optional().catch(undefined)
});

export type ArchiveMessageContent = z.infer<typeof archiveMessageContentSchema>;
