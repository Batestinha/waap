/** Account-bound contact operations. Every operation is authorized against an enabled plugin scope. */
export interface PluginContactSnapshot {
  identityId: string;
  wid: string;
  contactName?: string | undefined;
}

export interface PluginContactSaveReceipt {
  id: string;
  groupId: string | null;
  targetJson: unknown;
}

export interface PluginContactSaveInput {
  scopeId: string;
  groupWid: string;
  wid: string;
  contactName: string;
  /** null requires an absent contact; a string requires that exact current name. */
  expectedName: string | null;
  reason: string;
}

export interface PluginContactCapabilities {
  inspect(scopeId: string, wids: string[]): Promise<PluginContactSnapshot[]>;
  readSaveReceipts(scopeId: string): Promise<PluginContactSaveReceipt[]>;
  save(input: PluginContactSaveInput): Promise<{
    status: 'saved' | 'unchanged' | 'precondition-failed';
    contactName?: string | undefined;
  }>;
}
