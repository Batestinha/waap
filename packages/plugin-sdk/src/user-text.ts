export interface UserRefToken {
  kind: 'user_ref';
  wid: string;
  displayName?: string | null | undefined;
}

export type UserFacingTextPart = string | UserRefToken;
export type UserFacingText = string | UserFacingTextPart[];

