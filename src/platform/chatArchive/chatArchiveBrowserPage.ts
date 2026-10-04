import { createHash } from 'node:crypto';
import type { ChatArchiveSearchResult } from './chatArchiveService';
import { normalizedArchiveMediaMimeType } from './chatArchiveExportService';

/** The revision represents a freshly authorized projection, never an access grant. */
export function browserArchivePage<T extends { schemaVersion: 1; html: string }>(
  page: T, messages: ChatArchiveSearchResult[], knownRevision?: string,
) {
  const media = [...new Map(messages.flatMap(message => (message.media ?? [])
    .filter(asset => asset.hasBinary)
    .map(asset => [asset.id, { id: asset.id, mimeType: normalizedArchiveMediaMimeType(asset.mimeType),
      ...(asset.filename ? { filename: asset.filename } : {}),
      ...(asset.sizeBytes != null ? { sizeBytes: asset.sizeBytes } : {}) }] as const))).values()];
  const body = { ...page, media };
  const revision = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return knownRevision === revision
    ? { schemaVersion: 1 as const, notModified: true as const, revision }
    : { ...body, revision };
}
