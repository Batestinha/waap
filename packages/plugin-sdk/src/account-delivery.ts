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
