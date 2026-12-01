import type { PrismaClient } from '@prisma/client';
import { OperatorConsoleAuth } from './auth';
import type { OperatorConsoleAuthProvider } from './authProvider';
import { LocalAccountStore } from './localAccounts';
import { LocalOperatorConsoleAuth } from './localAuth';
import { OidcOperatorConsoleAuth } from './oidcAuth';
import { OidcClient } from '../identity/oidcClient';
import type { OperatorConsoleConfig } from './types';

/** Builds the configured sign-in provider (see config.ts selectAuthProvider). */
export async function createOperatorConsoleAuth(
  config: OperatorConsoleConfig,
  db: PrismaClient,
  log?: (line: string) => void
): Promise<OperatorConsoleAuthProvider & { close?: () => void }> {
  if (config.authProvider === 'oidc' && config.oidc) {
    const { oidc } = config;
    const auth = new OidcOperatorConsoleAuth(config, new LocalAccountStore(db),
      new OidcClient({ issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret, scopes: oidc.scopes }),
      { subjects: oidc.allowedSubjects, emails: oidc.allowedEmails, groups: oidc.allowedGroups }, oidc.label, log);
    await auth.init();
    return auth;
  }
  if (config.authProvider === 'local') {
    const auth = new LocalOperatorConsoleAuth(config, new LocalAccountStore(db), log);
    await auth.init();
    return auth;
  }
  return new OperatorConsoleAuth(config);
}
