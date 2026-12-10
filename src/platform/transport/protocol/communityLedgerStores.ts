import type { CommunityMutationLedgerFile, CommunityMutationLedgerStore } from './communityOperations';

/** The ledger the whatsmeow daemon keeps for the logged-in account. */
export function daemonCommunityMutationLedgerStore(options: {
  read(): Promise<string | undefined>;
  write(payload: string): Promise<void>;
}): CommunityMutationLedgerStore {
  return {
    async load() {
      const payload = await options.read();
      return payload !== undefined ? JSON.parse(payload) as unknown : undefined;
    },
    async save(document: CommunityMutationLedgerFile, beforeCommit: () => void) {
      const payload = JSON.stringify(document);
      beforeCommit();
      await options.write(payload);
    }
  };
}
