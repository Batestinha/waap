import { z } from 'zod';
import { normalizeLocale } from './locale';

const idSegment = '[a-z][a-z0-9-]*';
const dottedId = new RegExp(`^${idSegment}(?:\\.${idSegment})*$`);

export const messageNamespaceSchema = z.string().regex(dottedId);
export const messageCatalogSchema = z.record(z.string().min(1), z.string());

export const languagePackManifestSchema = z.object({
  packId: z.string().regex(dottedId),
  version: z.string().min(1),
  locale: z.string().transform(normalizeLocale),
  displayName: z.string().trim().min(1),
  fallbackLocale: z.string().transform(normalizeLocale).optional(),
  namespaces: z.array(messageNamespaceSchema).min(1)
});

export const languagePackCatalogsSchema = z.record(messageNamespaceSchema, messageCatalogSchema);
