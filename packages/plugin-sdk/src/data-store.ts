export interface PluginDataStoreRecord {
  id: string;
  profileId?: string | undefined;
  unitId: string | null;
  key: string;
  valueJson: unknown;
}

export interface PluginDataStore {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** Atomic conditional write. Undefined expected means the key must be absent. */
  compareAndSet?(key: string, expected: unknown, value: unknown, unitId?: string): Promise<boolean>;
  get<T = unknown>(key: string, unitId?: string | undefined): Promise<T | undefined>;
  list(): Promise<PluginDataStoreRecord[]>;
  /**
   * Scope IDs owned by the WhatsApp account bound to this runtime store.
   *
   * Older and in-memory stores may omit this method. Consumers must treat an
   * absent/undefined result as an intentionally unbound, backwards-compatible
   * store rather than as an account with no scopes.
   */
  accountUnitIds?(): Promise<string[] | undefined>;
  set(key: string, value: unknown, unitId?: string | undefined): Promise<void>;
  delete(key: string, unitId?: string | undefined): Promise<number>;
}


export interface CrewCollectionItem {
  id: string;
  key: string;
  value: unknown;
  revision: number;
  sourceBindingId: string;
  own: boolean;
  deleted: boolean;
  receipt: { revision: number; status: string } | null;
}

/** Reads and writes use the invoking plugin, current crew and locally enabled scope. Each bot acknowledges its own native result. */
export interface PluginCrewCollection {
  unitId?: string | undefined;
  profileId?: string | undefined;
  get(unitId: string, key: string): Promise<CrewCollectionItem | undefined>;
  page(unitId: string, after?: string): Promise<CrewCollectionItem[]>;
  put(unitId: string, key: string, value: unknown, expectedRevision: number, deleted?: boolean): Promise<boolean>;
  acknowledge(unitId: string, id: string, revision: number, status: 'confirmed' | 'preserved' | 'retry'): Promise<void>;
}
