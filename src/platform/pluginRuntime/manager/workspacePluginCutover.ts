import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { link, lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { satisfiesSemverRange } from '../semver';
import type { PluginDependency } from '../manifest';

export const connectorId = 'official.workspace-connector';
export const managerId = 'official.integration-manager';
export const calendarId = 'official.workspace-calendar';
export const piwigoId = 'official.piwigo-gallery';
export const archiveId = 'official.chat-archive';

export function workspaceDependency(dependency: PluginDependency, managerPresent: boolean): PluginDependency {
  return managerPresent && dependency.pluginId === connectorId && satisfiesSemverRange('0.8.12', dependency.versionRange)
    ? { ...dependency, pluginId: managerId, versionRange: '^1.0.0' } : dependency;
}

export function splitWorkspaceConfig(config: Record<string, unknown>) {
  const { allowedCapabilities, ...manager } = config;
  if (!Array.isArray(allowedCapabilities)) return { manager };
  return {
    manager: { ...manager, websiteAccountAccess: allowedCapabilities.includes('account.registration.v1') ||
      allowedCapabilities.includes('account.whatsapp-link.v1') },
    calendar: { publishCalendar: allowedCapabilities.includes('calendar.feed.replace.v1') },
    piwigo: { uploadsEnabled: allowedCapabilities.includes('gallery.media.upload.v1') }
  };
}

function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

/** Rebind only metadata. Link the original payload on the same volume, including on rollback.
 * Keep the source until the destination pair is durable enough to resume after a process restart. */
export async function moveWorkspaceStagedMedia(root: string, rollback = false, keepSource = false): Promise<number> {
  const from = rollback ? managerId : connectorId, to = rollback ? connectorId : managerId;
  const source = path.join(root, 'plugin-staging', from), target = path.join(root, 'plugin-staging', to);
  const entries = await readdir(source, { withFileTypes: true }).catch(error => {
    if (missing(error)) return []; throw error;
  });
  let moved = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/i.test(entry.name)) continue;
    const id = entry.name.slice(0, -5), meta = path.join(source, entry.name);
    const data = JSON.parse(await readFile(meta, 'utf8'));
    if (data.id !== id || data.pluginId !== from) throw new Error('Workspace staged media owner mismatch');
    await mkdir(target, { recursive: true });
    const oldBin = path.join(source, id + '.bin'), newBin = path.join(target, id + '.bin');
    const src = await lstat(oldBin).catch(error => { if (missing(error)) return undefined; throw error; });
    if (src) {
      if (!src.isFile() || src.size !== data.sizeBytes) throw new Error('Invalid staged Workspace payload');
      await link(oldBin, newBin).catch(error => { if (error.code !== 'EEXIST') throw error; });
    }
    const dst = await lstat(newBin);
    if (!dst.isFile() || dst.size !== data.sizeBytes || (src && (src.ino !== dst.ino || src.dev !== dst.dev))) {
      throw new Error('Conflicting staged Workspace payload');
    }
    const newMeta = path.join(target, entry.name), updated = { ...data, pluginId: to };
    const tmp = path.join(target, id + '-' + randomUUID() + '.metadata');
    try {
      await writeFile(tmp, JSON.stringify(updated), { flag: 'wx', mode: 0o600 });
      await link(tmp, newMeta).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if (!isDeepStrictEqual(updated, JSON.parse(await readFile(newMeta, 'utf8')))) throw new Error('Conflicting staged Workspace metadata');
    } finally { await unlink(tmp).catch(error => { if (!missing(error)) throw error; }); }
    if (!keepSource) {
      if (src) await unlink(oldBin);
      await unlink(meta);
    }
    moved++;
  }
  return moved;
}
