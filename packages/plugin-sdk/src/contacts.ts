/** Account-bound contact operations. Every operation is authorized against an enabled plugin scope. */
export interface PluginContactSnapshot {
  identityId: string;
  wid: string;
  contactName?: string | undefined;
  /** Structured first-name field from the same saved contact as contactName. */
  firstName?: string | undefined;
}

export interface PluginContactSaveReceipt {
  id: string;
  groupId: string | null;
  targetJson: unknown;
}

export interface PluginContactSaveInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  groupWid: string;
  wid: string;
  contactName: string;
  /** null requires an absent contact; a string requires that exact current name. */
  expectedName: string | null;
  /** When provided, also preserve edits to the structured first-name field. */
  expectedFirstName?: string | undefined;
  reason: string;
}

export interface PluginContactCapabilities {
  /** Confirmed WhatsApp saves on this account, ordered by id. */
  savedPage?(scopeId: string, after?: string): Promise<Array<{ id: string; wid: string; name: string }>>;
  /** Import a current crew member's verified saved contact from this plugin's collection. Never overwrite an existing local name. */
  receiveShared?(scopeId: string, itemId: string, revision: number): Promise<'confirmed' | 'preserved' | 'retry'>;
  inspect(scopeId: string, wids: string[]): Promise<PluginContactSnapshot[]>;
  readSaveReceipts(scopeId: string): Promise<PluginContactSaveReceipt[]>;
  save(input: PluginContactSaveInput): Promise<{
    status: 'saved' | 'unchanged' | 'precondition-failed';
    contactName?: string | undefined;
  }>;
}
