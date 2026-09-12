export interface PluginDataStoreRecord {
  id: string;
  scopeId: string | null;
  key: string;
  valueJson: unknown;
}

export interface PluginDataStore {
  get<T = unknown>(key: string, scopeId?: string | undefined): Promise<T | undefined>;
  list(): Promise<PluginDataStoreRecord[]>;
  /**
   * Scope IDs owned by the WhatsApp account bound to this runtime store.
   *
   * Older and in-memory stores may omit this method. Consumers must treat an
   * absent/undefined result as an intentionally unbound, backwards-compatible
   * store rather than as an account with no scopes.
   */
  accountScopeIds?(): Promise<string[] | undefined>;
  set(key: string, value: unknown, scopeId?: string | undefined): Promise<void>;
  delete(key: string, scopeId?: string | undefined): Promise<number>;
}

