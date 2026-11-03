import { z } from 'zod';
import { isSafeInlineArchiveMediaMimeType, normalizedArchiveMediaMimeType } from '../chatArchive/chatArchiveExportService';
import { readPluginStoredMedia } from '../pluginRuntime/runtime/pluginMediaStore';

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
  return inlineImageFromBuffer({ ...parsed, buffer: Buffer.from(parsed.bodyBase64, 'base64') }, maxBytes);
}

const STAGED_MEDIA_ID_PATTERN = /^[0-9a-f-]{36}$/i;

/**
 * One of a plugin's own staged files by id, for the operator's browser. No plugin
 * code runs, so a gallery can request many thumbnails at once; the listing that
 * handed out the ids was the plugin-authorized step.
 */
export async function stagedPluginInlineImage(input: { rootDir: string; pluginId: string; mediaId: string }, maxBytes = PLUGIN_INLINE_IMAGE_MAX_BYTES): Promise<PluginInlineImage> {
  if (!STAGED_MEDIA_ID_PATTERN.test(input.mediaId)) throw inlineImageError(400, 'Invalid plugin media id.');
  const stored = await readPluginStoredMedia(input);
  if (!stored) throw inlineImageError(404, 'That plugin media is not stored.');
  return inlineImageFromBuffer({ filename: stored.media.filename, mimeType: stored.media.mimeType, sha256: stored.media.sha256, buffer: stored.buffer }, maxBytes);
}

function inlineImageFromBuffer(input: { filename: string; mimeType: string; sha256: string; buffer: Buffer }, maxBytes: number): PluginInlineImage {
  const mimeType = normalizedArchiveMediaMimeType(input.mimeType);
  if (!mimeType.startsWith('image/') || !isSafeInlineArchiveMediaMimeType(mimeType)) {
    throw inlineImageError(415, 'The plugin returned media the console does not display inline.');
  }
  if (!input.buffer.length || input.buffer.length > maxBytes) {
    throw inlineImageError(413, 'The plugin returned media that is empty or too large to display.');
  }
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw inlineImageError(500, 'The plugin media has no usable content hash.');
  return { filename: inlineImageFilename(input.filename), mimeType, sha256: input.sha256, buffer: input.buffer };
}

function inlineImageFilename(value: string): string {
  const cleaned = value.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '');
  return cleaned.length ? cleaned.slice(0, 120) : 'image';
}

function inlineImageError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}
