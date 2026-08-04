import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from 'pino';
import type { TransportAdapter } from '../../transport/transportTypes';

export interface PluginStagedMedia {
  id: string;
  pluginId: string;
  messageId: string;
  filename: string;
  mimeType: string;
  extension?: string | undefined;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export type StagePluginMediaResult =
  | { ok: true; media: PluginStagedMedia }
  | {
      ok: false;
      reason: 'not-found' | 'too-large' | 'extension-not-allowed';
      message: string;
      filename?: string | undefined;
      extension?: string | undefined;
      sizeBytes?: number | undefined;
    };

export interface StagePluginMediaOptions {
  fallbackFilename?: string | undefined;
  maxBytes?: number | undefined;
  allowedExtensions?: readonly string[] | undefined;
}

export interface PluginStoredMedia {
  media: PluginStagedMedia;
  buffer: Buffer;
}

export interface PluginStoredMediaFile {
  media: PluginStagedMedia;
  path: string;
}

export interface PluginMediaStore {
  stageMessage(messageId: string, options?: StagePluginMediaOptions): Promise<StagePluginMediaResult>;
  read(mediaId: string): Promise<PluginStoredMedia | undefined>;
  openFile?(mediaId: string): Promise<PluginStoredMediaFile | undefined>;
  delete(mediaId: string): Promise<void>;
}

export class LocalPluginMediaStore {
  constructor(private readonly input: {
    rootDir: string;
    transport: TransportAdapter;
    logger?: Logger | undefined;
  }) {}

  forPlugin(pluginId: string): PluginMediaStore {
    return new ScopedPluginMediaStore({ ...this.input, pluginId });
  }
}

class ScopedPluginMediaStore implements PluginMediaStore {
  private readonly safePluginId: string;

  constructor(private readonly input: {
    pluginId: string;
    rootDir: string;
    transport: TransportAdapter;
    logger?: Logger | undefined;
  }) {
    this.safePluginId = sanitizePathSegment(input.pluginId);
  }

  async stageMessage(messageId: string, options: StagePluginMediaOptions = {}): Promise<StagePluginMediaResult> {
    if (this.input.transport.downloadMediaToFile) {
      return this.stageMessageToFile(messageId, options);
    }
    const media = await this.input.transport.downloadMedia(messageId);
    if (!media) {
      return {
        ok: false,
        reason: 'not-found',
        message: 'Media is no longer available to download.'
      };
    }

    const filename = sanitizeFilename(media.filename || options.fallbackFilename || `${messageId}.bin`);
    const extension = extensionOf(filename);
    const allowedExtensions = new Set((options.allowedExtensions ?? []).map((entry) => entry.toLowerCase().replace(/^\./, '')));
    if (allowedExtensions.size > 0 && (!extension || !allowedExtensions.has(extension))) {
      return {
        ok: false,
        reason: 'extension-not-allowed',
        message: 'File type is not allowed.',
        filename,
        ...(extension ? { extension } : {})
      };
    }

    if (options.maxBytes !== undefined && media.buffer.length > options.maxBytes) {
      return {
        ok: false,
        reason: 'too-large',
        message: 'File is larger than the configured limit.',
        filename,
        ...(extension ? { extension } : {}),
        sizeBytes: media.buffer.length
      };
    }

    const staged: PluginStagedMedia = {
      id: randomUUID(),
      pluginId: this.input.pluginId,
      messageId,
      filename,
      mimeType: media.mimeType,
      ...(extension ? { extension } : {}),
      sizeBytes: media.buffer.length,
      sha256: createHash('sha256').update(media.buffer).digest('hex'),
      createdAt: new Date().toISOString()
    };

    await mkdir(this.pluginDir(), { recursive: true });
    await Promise.all([
      writeFile(this.dataPath(staged.id), media.buffer),
      writeFile(this.metaPath(staged.id), JSON.stringify(staged, null, 2))
    ]);

    this.input.logger?.debug({ pluginId: this.input.pluginId, mediaId: staged.id, messageId }, 'Plugin media staged');
    return { ok: true, media: staged };
  }

  private async stageMessageToFile(
    messageId: string,
    options: StagePluginMediaOptions
  ): Promise<StagePluginMediaResult> {
    const mediaId = randomUUID();
    await mkdir(this.pluginDir(), { recursive: true });
    const partialPath = path.join(this.pluginDir(), `${mediaId}.partial`);
    try {
      const result = await this.input.transport.downloadMediaToFile!(messageId, partialPath, {
        ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {})
      });
      if (!result.ok) {
        await rm(partialPath, { force: true });
        return {
          ok: false,
          reason: result.reason,
          message: result.reason === 'too-large'
            ? 'File is larger than the configured limit.'
            : 'Media is no longer available to download.',
          ...(result.sizeBytes !== undefined ? { sizeBytes: result.sizeBytes } : {})
        };
      }

      const filename = sanitizeFilename(result.filename || options.fallbackFilename || `${messageId}.bin`);
      const extension = extensionOf(filename);
      const allowedExtensions = normalizedAllowedExtensions(options.allowedExtensions);
      if (allowedExtensions.size > 0 && (!extension || !allowedExtensions.has(extension))) {
        await rm(partialPath, { force: true });
        return {
          ok: false,
          reason: 'extension-not-allowed',
          message: 'File type is not allowed.',
          filename,
          ...(extension ? { extension } : {})
        };
      }

      const dataPath = this.dataPath(mediaId);
      await rename(partialPath, dataPath);
      const staged: PluginStagedMedia = {
        id: mediaId,
        pluginId: this.input.pluginId,
        messageId,
        filename,
        mimeType: result.mimeType,
        ...(extension ? { extension } : {}),
        sizeBytes: result.sizeBytes,
        sha256: await hashFile(dataPath),
        createdAt: new Date().toISOString()
      };
      await writeFile(this.metaPath(mediaId), JSON.stringify(staged, null, 2));
      this.input.logger?.debug({ pluginId: this.input.pluginId, mediaId, messageId }, 'Plugin media staged');
      return { ok: true, media: staged };
    } catch (error) {
      await rm(partialPath, { force: true }).catch(() => undefined);
      await rm(this.dataPath(mediaId), { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async read(mediaId: string): Promise<PluginStoredMedia | undefined> {
    const safeMediaId = assertSafeMediaId(mediaId);
    try {
      const [rawMeta, buffer] = await Promise.all([
        readFile(this.metaPath(safeMediaId), 'utf8'),
        readFile(this.dataPath(safeMediaId))
      ]);
      const media = JSON.parse(rawMeta) as PluginStagedMedia;
      if (media.pluginId !== this.input.pluginId || media.id !== safeMediaId) {
        return undefined;
      }
      return { media, buffer };
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async openFile(mediaId: string): Promise<PluginStoredMediaFile | undefined> {
    const safeMediaId = assertSafeMediaId(mediaId);
    try {
      const rawMeta = await readFile(this.metaPath(safeMediaId), 'utf8');
      const media = JSON.parse(rawMeta) as PluginStagedMedia;
      if (media.pluginId !== this.input.pluginId || media.id !== safeMediaId) {
        return undefined;
      }
      await stat(this.dataPath(safeMediaId));
      return { media, path: this.dataPath(safeMediaId) };
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async delete(mediaId: string): Promise<void> {
    const safeMediaId = assertSafeMediaId(mediaId);
    await Promise.all([
      rm(this.metaPath(safeMediaId), { force: true }),
      rm(this.dataPath(safeMediaId), { force: true })
    ]);
  }

  private pluginDir(): string {
    return path.join(this.input.rootDir, 'plugin-staging', this.safePluginId);
  }

  private dataPath(mediaId: string): string {
    return path.join(this.pluginDir(), `${mediaId}.bin`);
  }

  private metaPath(mediaId: string): string {
    return path.join(this.pluginDir(), `${mediaId}.json`);
  }
}

function sanitizePathSegment(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_.-]+/g, '_') || 'plugin';
}

function sanitizeFilename(value: string): string {
  return path.basename(value).replace(/[\x00-\x1f\x7f]+/g, '').trim() || 'media.bin';
}

function extensionOf(filename: string): string | undefined {
  const ext = path.extname(filename).toLowerCase().replace(/^\./, '');
  return ext || undefined;
}

function normalizedAllowedExtensions(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map((entry) => entry.toLowerCase().replace(/^\./, '')));
}

function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function assertSafeMediaId(mediaId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(mediaId)) {
    throw new Error('Invalid plugin media id.');
  }
  return mediaId;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}
