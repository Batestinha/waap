/** A synchronous decision. The request reference has no API for reading or sending data. */
export interface AccountOperation {
  readonly reference: string;
  readonly purpose: 'login' | 'recovery' | 'registration' | 'link' | 'resolve' | 'readiness';
  readonly locale: string;
  readonly scopeEnabled: boolean;
  readonly eligibleMember: boolean;
  readonly independentEnabled: boolean;
  readonly explicitGrant: boolean;
  readonly denied: boolean;
  readonly separate: boolean;
}
export type AccountDecision =
  | { action: 'deny' | 'allow' }
  | { action: 'combined' | 'separate'; template: string };
export interface AccountDeliveryProvider {
  decideAccountOperation(request: Readonly<AccountOperation>): AccountDecision;
}

export type AccountAccessMode = 'inherit' | 'enabled' | 'disabled';
export type AccountAccessChange =
  | { botId: string; revision: number; mode: AccountAccessMode }
  | { botId: string; revision: number; grant: string }
  | { botId: string; revision: number; revoke: string };

/** Host authority for the installed account-delivery provider. Exposes stable identity IDs and labels only. */
export interface AccountAccessConsole {
  findBots(query: string, after?: string): Promise<{ options: Array<{ value: string; label: string }>; next?: string }>;
  read(botId: string): Promise<{ id: string; name: string; revision: number; mode: AccountAccessMode;
    grants: Array<{ id: string; label: string }> }>;
  findPeople(query: string): Promise<Array<{ value: string; label: string }>>;
  change(input: AccountAccessChange): Promise<void>;
}
