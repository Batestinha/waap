import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { messageCatalogSchema, messageNamespaceSchema } from './schemas';
import { assistantMessages } from '../../plugins/official/nl-assistant/messages';
import { CORE_EN_MESSAGES, CORE_MESSAGE_NAMESPACE } from './defaultCatalog';
import type { MessageCatalog } from './types';

export function collectDefaultLanguageCatalogs(): Record<string, MessageCatalog> {
  return { [CORE_MESSAGE_NAMESPACE]: CORE_EN_MESSAGES, 'official.nl-assistant': assistantMessages };
}

/** Only immutable installed source defaults belong in a redistributable pack. */
export async function collectInstalledLanguageCatalogs(db: Pick<PrismaClient, 'pluginInstallation' | 'pluginDefinition'>): Promise<Record<string, MessageCatalog>> {
  const sources = collectDefaultLanguageCatalogs();
  const rows = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED' },
    select: { pluginId: true, version: true, manifestJson: true }, orderBy: { pluginId: 'asc' } });
  for (const row of rows) {
    if (row.pluginId === 'official.nl-assistant') continue;
    let manifest = row.manifestJson;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Object.hasOwn(manifest, 'defaultMessages')) {
      const definition = await db.pluginDefinition.findUnique({ where: { pluginId_version: { pluginId: row.pluginId, version: row.version } },
        select: { manifestJson: true } });
      manifest = definition?.manifestJson ?? manifest;
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`Invalid stored manifest for ${row.pluginId}`);
    const namespace = messageNamespaceSchema.parse(manifest.messageNamespace);
    if (namespace !== row.pluginId && !namespace.startsWith(row.pluginId + '.')) throw new Error(`Foreign message namespace for ${row.pluginId}`);
    if (Object.hasOwn(sources, namespace)) throw new Error(`Duplicate message namespace: ${namespace}`);
    if (!manifest.defaultMessages) throw new Error(`Reinstall ${row.pluginId} ${row.version} to restore its source message catalog.`);
    const catalog = messageCatalogSchema.parse(manifest.defaultMessages);
    if (Object.keys(catalog).some(key => !key.startsWith(namespace + '.'))) throw new Error(`Foreign message key in ${namespace}`);
    sources[namespace] = catalog;
  }
  return sources;
}

// The distributed snapshot makes pack development and CI independent of a running installation.
export const distributedSourceSchema = z.record(messageNamespaceSchema, z.object({
  version: z.string(), packageSha256: z.string().nullable(), sourceCommit: z.string(), messages: messageCatalogSchema
}));
export async function readDistributedPluginSources(root = path.resolve('language-packs')) {
  return distributedSourceSchema.parse(JSON.parse(await readFile(path.join(root, 'plugin-sources.json'), 'utf8')));
}
export async function collectDistributableCatalogs() {
  const sources = collectDefaultLanguageCatalogs();
  for (const [ns, entry] of Object.entries(await readDistributedPluginSources())) {
    if (Object.hasOwn(sources, ns) || Object.keys(entry.messages).some(key => !key.startsWith(ns + '.'))) throw new Error(`Invalid distributed namespace: ${ns}`);
    sources[ns] = entry.messages;
  }
  return sources;
}
