import { z } from 'zod';
import { isSafeInlineArchiveMediaMimeType, normalizedArchiveMediaMimeType } from '../chatArchive/chatArchiveExportService';

/** Largest image a plugin may hand the console for inline display (stickers are far smaller). */
export const PLUGIN_INLINE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const pluginInlineImageSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bodyBase64: z.string().min(1)
}).strict();

export interface PluginInlineImage {
  filename: string;
  mimeType: string;
  sha256: string;
  buffer: Buffer;
}

/**
 * Validates an image a plugin console operation returns for the operator's browser.
 * Only still or animated image types the archive already renders inline pass; the
 * browser gets the declared type, never sniffed content.
 */
export function parsePluginInlineImage(value: unknown, maxBytes = PLUGIN_INLINE_IMAGE_MAX_BYTES): PluginInlineImage {
  const parsed = pluginInlineImageSchema.parse(value);
  const mimeType = normalizedArchiveMediaMimeType(parsed.mimeType);
  if (!mimeType.startsWith('image/') || !isSafeInlineArchiveMediaMimeType(mimeType)) {
    throw inlineImageError(415, 'The plugin returned media the console does not display inline.');
  }
  const buffer = Buffer.from(parsed.bodyBase64, 'base64');
  if (!buffer.length || buffer.length > maxBytes) {
    throw inlineImageError(413, 'The plugin returned media that is empty or too large to display.');
  }
  return { filename: inlineImageFilename(parsed.filename), mimeType, sha256: parsed.sha256, buffer };
}

function inlineImageFilename(value: string): string {
  const cleaned = value.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '');
  return cleaned.length ? cleaned.slice(0, 120) : 'image';
}

function inlineImageError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}
