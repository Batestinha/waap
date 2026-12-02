import type { PrismaClient } from '@prisma/client';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pluginPackageManifestSchema, isPackageCompatibleWithCore } from '../pluginRuntime/manager/pluginPackageManifest';
import { normalizeLocale } from './locale';
import { messageCatalogSchema } from './schemas';
import { languageCatalogsSha256, type LanguageCatalogContribution, type LanguageCatalogSourceProvider } from './languagePackRefresh';

const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

/** Installed package data only; reading a translation never imports plugin code. */
export function installedPluginLanguageCatalogs(db: Pick<PrismaClient, 'pluginInstallation'>): LanguageCatalogSourceProvider {
  return async (_whatsAppAccountId, requestedLocale, packNamespaces) => {
    const locale = normalizeLocale(requestedLocale);
    const installations = await db.pluginInstallation.findMany({
      where: { status: 'INSTALLED', installedPath: { not: null } },
      select: { pluginId: true, version: true, installedPath: true, checksumSha256: true, packageManifestJson: true }
    });
    const contributions: LanguageCatalogContribution[] = [];
    const namespaces = new Set<string>();
    for (const installation of installations) {
      if (!installation.installedPath) continue;
      const manifest = pluginPackageManifestSchema.parse(installation.packageManifestJson);
      if (manifest.pluginId !== installation.pluginId || manifest.version !== installation.version) {
        throw new Error('Installed plugin language source identity mismatch');
      }
      if (packNamespaces?.has(manifest.messageNamespace) || !isPackageCompatibleWithCore(manifest)) continue;
      const catalog = await readPackageCatalog(installation.installedPath, locale, manifest.messageNamespace);
      if (!catalog) continue;
      if (manifest.messageNamespace !== manifest.pluginId && !manifest.messageNamespace.startsWith(`${manifest.pluginId}.`)) {
        throw new Error('Plugin language namespace belongs to another owner');
      }
      if (namespaces.has(manifest.messageNamespace)) throw new Error(`Multiple installed language sources for ${manifest.messageNamespace}`);
      namespaces.add(manifest.messageNamespace);
      contributions.push({
        namespace: manifest.messageNamespace,
        locale,
        catalog,
        provenance: {
          kind: 'plugin',
          source: manifest.pluginId,
          version: manifest.version,
          catalogSha256: languageCatalogsSha256({ [manifest.messageNamespace]: catalog }),
          ...(installation.checksumSha256 ? { packageSha256: installation.checksumSha256 } : {})
        }
      });
    }
    return contributions;
  };
}

async function readPackageCatalog(packageDir: string, locale: string, namespace: string) {
  const root = await realpath(packageDir);
  const parts = ['locales', locale, `${namespace}.json`];
  let candidate = root;
  for (const part of parts) {
    candidate = path.join(candidate, part);
    let stat;
    try { stat = await lstat(candidate); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error('Plugin language catalog cannot use symbolic links');
  }
  const resolved = await realpath(candidate);
  const relative = path.relative(root, resolved);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Plugin language catalog escapes its package');
  }
  const file = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_CATALOG_BYTES) throw new Error('Invalid plugin language catalog file');
    const buffer = Buffer.alloc(MAX_CATALOG_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await file.read(buffer, size, buffer.length - size, null);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size > MAX_CATALOG_BYTES) throw new Error('Invalid plugin language catalog file');
    const catalog = messageCatalogSchema.parse(JSON.parse(buffer.subarray(0, size).toString('utf8')));
    if (Object.keys(catalog).some((key) => !key.startsWith(`${namespace}.`))) {
      throw new Error(`Plugin language catalog contains a foreign message key: ${namespace}`);
    }
    return catalog;
  } finally { await file.close(); }
}
