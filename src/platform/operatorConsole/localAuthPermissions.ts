import { chownSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { posix as path } from 'node:path';

const DEFAULT_RUNTIME_UID = 62003;
const DEFAULT_RUNTIME_GID = 62003;
const DEFAULT_RUNTIME_HOME = '/app/tmp/runtime-user-home';

/**
 * The one-shot WhatsApp linker only needs transport, database, and Redis
 * configuration. It must not inherit bot-only integration credentials from the
 * operator-console process, especially secret-file paths that are deliberately
 * unreadable after the child drops privileges.
 */
const SESSION_LINKER_CONFIG_OVERRIDES: Readonly<Record<string, string>> = {
  BOT_ENV_FILE: '/dev/null',
  BOT_INTERNAL_ADMIN_TOKEN: '',
  BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
  TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
  PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
  EVENT_CALENDAR_PUBLICATION_MODE: 'legacy',
  WORKSPACE_CONNECTOR_BASE_URL: '',
  WORKSPACE_CONNECTOR_OIDC_ISSUER: '',
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE: '',
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: '',
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
  WORKSPACE_CONNECTOR_INSTALLATION_ID: '',
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED: 'false',
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: ''
};

export function runtimeUserChildOptions(): { uid?: number; gid?: number } {
  const ids = runtimeUserIds();
  return ids ? { uid: ids.uid, gid: ids.gid } : {};
}

export function runtimeUserChildEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const ids = runtimeUserIds();
  if (!ids) {
    return {};
  }
  const runtimeHome = runtimeUserHomePath(env);
  ensureRuntimeUserHomeWritable(runtimeHome, ids.uid, ids.gid);
  return runtimeUserHomeEnvironment(runtimeHome);
}

export function sessionLinkerChildEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...runtimeUserChildEnvironment(env),
    ...SESSION_LINKER_CONFIG_OVERRIDES
  };
}

export function runtimeUserHomeEnvironment(runtimeHome: string): Record<string, string> {
  return {
    HOME: runtimeHome,
    XDG_CONFIG_HOME: path.join(runtimeHome, '.config'),
    XDG_CACHE_HOME: path.join(runtimeHome, '.cache'),
    PUPPETEER_CACHE_DIR: path.join(runtimeHome, '.cache', 'puppeteer')
  };
}

export function ensureLocalAuthPathWritable(localAuthPath: string, whatsAppSessionId: string): void {
  const ids = runtimeUserIds();
  if (!ids) {
    return;
  }
  const sessionDir = path.join(localAuthPath, `session-${whatsAppSessionId}`);
  mkdirSync(sessionDir, { recursive: true });
  chownExisting(localAuthPath, ids.uid, ids.gid);
  chownRecursive(sessionDir, ids.uid, ids.gid);
}

function runtimeUserIds(): { uid: number; gid: number } | null {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    return null;
  }
  return {
    uid: positiveInteger(process.env.WA_BOT_RUNTIME_UID) ?? DEFAULT_RUNTIME_UID,
    gid: positiveInteger(process.env.WA_BOT_RUNTIME_GID) ?? DEFAULT_RUNTIME_GID
  };
}

function runtimeUserHomePath(env: NodeJS.ProcessEnv): string {
  const configured = String(env.WA_BOT_RUNTIME_HOME ?? '').trim();
  return configured || DEFAULT_RUNTIME_HOME;
}

function ensureRuntimeUserHomeWritable(runtimeHome: string, uid: number, gid: number): void {
  mkdirSync(path.join(runtimeHome, '.config'), { recursive: true });
  mkdirSync(path.join(runtimeHome, '.cache', 'puppeteer'), { recursive: true });
  chownRecursive(runtimeHome, uid, gid);
}

function chownRecursive(targetPath: string, uid: number, gid: number): void {
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    return;
  }
  chownSync(targetPath, uid, gid);
  if (!stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(targetPath)) {
    chownRecursive(path.join(targetPath, entry), uid, gid);
  }
}

function chownExisting(targetPath: string, uid: number, gid: number): void {
  try {
    const stat = lstatSync(targetPath);
    if (!stat.isSymbolicLink()) {
      chownSync(targetPath, uid, gid);
    }
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function positiveInteger(value: unknown): number | null {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
