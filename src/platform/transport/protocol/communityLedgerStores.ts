import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CommunityMutationLedgerFile, CommunityMutationLedgerStore } from './communityOperations';

export const COMMUNITY_MUTATION_LEDGER_FILENAME = 'community-mutation-ledger.json';

/** The ledger as a JSON file, replaced atomically by rename. */
export function fileCommunityMutationLedgerStore(path: () => string): CommunityMutationLedgerStore {
  return {
    async load() {
      try {
        return JSON.parse(await readFile(path(), 'utf8')) as unknown;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
    },
    async save(document: CommunityMutationLedgerFile, beforeCommit: () => void) {
      const ledgerPath = path();
      const temporaryPath = `${ledgerPath}.${process.pid}.tmp`;
      await mkdir(dirname(ledgerPath), { recursive: true });
      await writeFile(temporaryPath, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      beforeCommit();
      await rename(temporaryPath, ledgerPath);
    }
  };
}

/** The daemon's ledger store; it can also move the former provider's ledger in for good. */
export interface DaemonCommunityMutationLedgerStore extends CommunityMutationLedgerStore {
  /**
   * When the former provider kept a ledger on disk and the daemon holds none, copy it into the daemon,
   * so the daemon keeps it once that provider's folder is gone. Returns whether it copied one.
   */
  adoptLegacy(): Promise<boolean>;
}

/**
 * The ledger the whatsmeow daemon keeps for the logged-in account. Until the daemon holds one, the
 * ledger the former provider kept on disk for the same account is read, so a mutation it already
 * sent is never sent a second time; the first save (or adoptLegacy) moves it into the daemon.
 */
export function daemonCommunityMutationLedgerStore(options: {
  read(): Promise<string | undefined>;
  write(payload: string): Promise<void>;
  legacy?: CommunityMutationLedgerStore | undefined;
}): DaemonCommunityMutationLedgerStore {
  return {
    async load() {
      const payload = await options.read();
      if (payload !== undefined) {
        return JSON.parse(payload) as unknown;
      }
      return options.legacy ? options.legacy.load() : undefined;
    },
    async save(document: CommunityMutationLedgerFile, beforeCommit: () => void) {
      const payload = JSON.stringify(document);
      beforeCommit();
      await options.write(payload);
    },
    async adoptLegacy() {
      const document = options.legacy ? await options.legacy.load() : undefined;
      if (document === undefined || (await options.read()) !== undefined) {
        return false;
      }
      await options.write(JSON.stringify(document));
      return true;
    }
  };
}
