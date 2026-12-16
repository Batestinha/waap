import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db/prisma';
import { nativeArchiveOrigin } from '../chatArchive/chatArchiveWebConfig';
import { OidcClient } from '../identity/oidcClient';
import { createMemberArchiveSite } from './memberArchiveSite';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';

/**
 * Starts waap's own member archive site when WABP_ARCHIVE_PUBLIC_URL is set (bots then send one-time sign-in
 * links to it). It listens on WABP_ARCHIVE_PORT (default 3101) of the console container. Members may also sign
 * in with an OpenID Connect account they connected: WABP_ARCHIVE_OIDC_* settings, defaulting to WABP_OIDC_*.
 */
export async function startMemberArchiveSite(input: {
  repoRoot: string;
  accountRuntimes: Pick<OperatorConsoleAccountRuntimeService, 'runtimeBridgeTarget' | 'launcherState'>;
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv | undefined;
}): Promise<FastifyInstance | null> {
  const env = input.env ?? process.env;
  const publicUrl = env.WABP_ARCHIVE_PUBLIC_URL?.trim();
  if (!publicUrl) return null;
  const origins = [...new Set([nativeArchiveOrigin(publicUrl),
    ...(env.WABP_ARCHIVE_EXTRA_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean).map(nativeArchiveOrigin)])];
  const issuer = env.WABP_ARCHIVE_OIDC_ISSUER?.trim() || env.WABP_OIDC_ISSUER?.trim();
  const clientId = env.WABP_ARCHIVE_OIDC_CLIENT_ID?.trim() || env.WABP_OIDC_CLIENT_ID?.trim();
  const secretFile = env.WABP_ARCHIVE_OIDC_CLIENT_SECRET_FILE?.trim() || env.WABP_OIDC_CLIENT_SECRET_FILE?.trim();
  const clientSecret = secretFile ? readFileSync(secretFile, 'utf8').trim()
    : env.WABP_ARCHIVE_OIDC_CLIENT_SECRET?.trim() || env.WABP_OIDC_CLIENT_SECRET?.trim() || '';
  const oidc = issuer && clientId ? {
    client: new OidcClient({ issuer, clientId, clientSecret }),
    label: env.WABP_ARCHIVE_OIDC_LABEL?.trim() || env.WABP_OIDC_LABEL?.trim() || new URL(issuer).hostname
  } : undefined;
  const bindingEnvFiles = new Map<string, string>();
  const botTarget = (runtimeBindingId: string) => {
    try {
      const envFile = bindingEnvFiles.get(runtimeBindingId);
      const target = input.accountRuntimes.runtimeBridgeTarget(envFile);
      if (target.runtimeBindingId !== runtimeBindingId || !target.token.trim()) return null;
      return { baseUrl: target.appBaseUrl, token: target.token };
    } catch {
      return null;
    }
  };
  const refreshBindings = async () => {
    const state = await input.accountRuntimes.launcherState();
    for (const runtime of state.runtimes) {
      if (runtime.envFile && runtime.runtimeBindingId) bindingEnvFiles.set(runtime.runtimeBindingId, runtime.envFile);
    }
  };
  await refreshBindings().catch(() => undefined);
  const refresh = setInterval(() => { void refreshBindings().catch(() => undefined); }, 60_000);
  refresh.unref();
  const site = createMemberArchiveSite({
    db: prisma,
    origins,
    staticRoot: path.join(input.repoRoot, 'dist', 'member-archive-client'),
    botTarget,
    oidc,
    log: input.log
  });
  site.addHook('onClose', async () => clearInterval(refresh));
  const port = Number.parseInt(env.WABP_ARCHIVE_PORT ?? '', 10) || 3101;
  await site.listen({ host: '0.0.0.0', port });
  input.log(`[member-archive] Member archive site: ${origins[0]} (port ${port})${oidc ? `, ${oidc.label} accounts can be connected` : ''}.`);
  return site;
}
