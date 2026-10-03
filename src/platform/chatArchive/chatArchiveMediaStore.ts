import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface ChatArchiveMediaStore {
  write(input: { whatsAppAccountId: string; mediaId: string; buffer: Buffer }): Promise<string>;
  read(storageKey: string): Promise<Buffer | null>;
  delete(storageKey: string): Promise<void>;
}

export class LocalChatArchiveMediaStore implements ChatArchiveMediaStore {
  constructor(private readonly rootDir = path.resolve(process.cwd(), 'data', 'chat-archive-media')) {}

  async write(input: { whatsAppAccountId: string; mediaId: string; buffer: Buffer }): Promise<string> {
    const storageKey = path.posix.join(safePathSegment(input.whatsAppAccountId), `${safePathSegment(input.mediaId)}.bin`);
    const target = this.resolveStorageKey(storageKey);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, input.buffer);
    return storageKey;
  }

  async read(storageKey: string): Promise<Buffer | null> {
    try {
      return await readFile(this.resolveStorageKey(storageKey));
    } catch (error) {
      if (isMissingFileError(error)) {
        return null;
      }
      throw error;
    }
  }

  async delete(storageKey: string): Promise<void> {
    await rm(this.resolveStorageKey(storageKey), { force: true });
  }

  private resolveStorageKey(storageKey: string): string {
    const normalized = storageKey.replace(/\\/g, '/');
    const target = path.resolve(this.rootDir, normalized);
    const relative = path.relative(this.rootDir, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Invalid chat archive media storage key.');
    }
    return target;
  }
}

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^\.+/, '') || 'unknown';
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
