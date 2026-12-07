import { z } from 'zod';
import {
  commaSeparatedList,
  optionalGroupId,
  optionalUrlString,
  readStrictDeploymentSecretFile
} from '../../config/configPrimitives';
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';

/**
 * The Topomare deployment's settings. The account runtime's configuration includes them (env names unchanged for
 * existing installs); each is inert unless set. Nothing outside integrations/ reads them except through this file.
 */
export const topomareDeploymentEnvShape = {
  PIWIGO_GALLERY_DEFAULT_BASE_URL: optionalUrlString,
  TOPOMARE_OIDC_ISSUER: optionalUrlString,
  TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: z.string().optional().default(''),
  TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: z.string().optional().default(''),
  TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE: z.string().optional(),
  TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID: z.string().optional(),
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: z.string().optional(),
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: z.string().optional(),
  TOPOMARE_CHATARCHIVE_MODE: z.enum(['off', 'active']).default('off'),
  TOPOMARE_CHATARCHIVE_PUBLIC_URL: optionalUrlString,
  TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID: z.string().default(''),
  TOPOMARE_CHATARCHIVE_SCOPE_IDS: commaSeparatedList,
  TOPOMARE_WABP_PROVIDER_NAMESPACE: z.string().optional().default(''),
  TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: z.string().optional().default(''),
  PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: optionalGroupId,
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: z.string().optional().default(''),
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: z.coerce.number().int().min(1).max(1_000).default(5),
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: z.coerce.number().int().min(1).max(10_000).default(60),
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: z.coerce.number().int().min(500).max(3_000).default(2_500),
  /**
   * The sender is one of a crew's, behind the host's crew relay (which holds the attested loopback port). Env files
   * say 'true' or 'false' (empty = false); an already parsed boolean passes, as configuration is parsed again with
   * the database's overrides.
   */
  TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY: z.preprocess(
    (value) => (value === undefined || value === '' || value === 'false' ? false : value === 'true' ? true : value),
    z.boolean()
  )
};

const topomareDeploymentEnvSchema = z.object(topomareDeploymentEnvShape);
type TopomareDeploymentEnv = z.infer<typeof topomareDeploymentEnvSchema>;

export const TOPOMARE_DEPLOYMENT_ENV_KEYS = [
  'PIWIGO_GALLERY_DEFAULT_BASE_URL',
  'TOPOMARE_OIDC_ISSUER',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE',
  'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE',
  'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_MODE',
  'TOPOMARE_CHATARCHIVE_PUBLIC_URL',
  'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_SCOPE_IDS',
  'TOPOMARE_WABP_PROVIDER_NAMESPACE',
  'TOPOMARE_PIWIGO_PROVIDER_NAMESPACE',
  'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE',
  'TOPOMARE_MFA_WHATSAPP_CONFIG_GID',
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
  'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
  'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE',
  'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS',
  'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS',
  'TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY'
] as const satisfies readonly (keyof TopomareDeploymentEnv)[];

/** Settings a configuration built by hand (tests, tools) may leave out. */
export type TopomareDeploymentOptionalKey =
  | 'TOPOMARE_CHATARCHIVE_MODE'
  | 'TOPOMARE_CHATARCHIVE_PUBLIC_URL'
  | 'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID'
  | 'TOPOMARE_CHATARCHIVE_SCOPE_IDS'
  | 'TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY';

export interface TopomareDeploymentSecrets {
  topomareWabpGalleryServiceOidcClientSecret: string;
  piwigoCalendarPublicationSecret: string;
  topomareMfaWhatsappBearerToken: string;
  topomareMfaWhatsappFingerprintKey: string;
  topomareMfaWhatsappSecretOwnerUid?: number | undefined;
}

export type TopomareDeploymentConfig = TopomareDeploymentSecrets & {
  TOPOMARE_CHATARCHIVE_MODE?: 'off' | 'active' | undefined;
  TOPOMARE_CHATARCHIVE_PUBLIC_URL?: string | undefined;
  TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID?: string | undefined;
  TOPOMARE_CHATARCHIVE_SCOPE_IDS?: string[] | undefined;
  TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY?: boolean | undefined;
};

/** Reads and checks the deployment's secret files (moved unchanged from runtimeConfig.ts). */
export function readTopomareDeploymentSecrets(
  input: Record<string, unknown>,
  parsed: TopomareDeploymentEnv & { NODE_ENV: string }
): TopomareDeploymentSecrets {
  const topomareWabpGalleryServiceOidcClientSecret = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE,
    'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE'
  );
  const piwigoCalendarPublicationSecret = readStrictDeploymentSecretFile(
    parsed.PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE,
    'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE'
  );
  if (
    (
      parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE
      || parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE
      || parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE
    )
    && parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID === undefined
  ) {
    throw new Error(
      'TOPOMARE_MFA_WHATSAPP_CONFIG_GID is required with the receiver files.'
    );
  }
  const topomareMfaWhatsappSecretOwnerUid = topomareMfaWhatsappExpectedSecretOwnerUid(
    input,
    parsed
  );
  const topomareMfaWhatsappBearerToken = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE,
    'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
    parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    topomareMfaWhatsappSecretOwnerUid
  );
  if (
    topomareMfaWhatsappBearerToken !== ''
    && !/^[\x21-\x7e]{16,4096}$/u.test(topomareMfaWhatsappBearerToken)
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE contains invalid bearer-token bytes.');
  }
  const topomareMfaWhatsappFingerprintKey = readStrictDeploymentSecretFile(
    parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE,
    'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
    parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    topomareMfaWhatsappSecretOwnerUid
  );
  if (
    topomareMfaWhatsappFingerprintKey !== ''
    && !/^[A-Za-z0-9_-]{43,128}$/u.test(topomareMfaWhatsappFingerprintKey)
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE contains invalid fingerprint-key bytes.');
  }
  return {
    topomareWabpGalleryServiceOidcClientSecret,
    piwigoCalendarPublicationSecret,
    topomareMfaWhatsappBearerToken,
    topomareMfaWhatsappFingerprintKey,
    ...(topomareMfaWhatsappSecretOwnerUid === undefined
      ? {}
      : { topomareMfaWhatsappSecretOwnerUid })
  };
}

function topomareMfaWhatsappExpectedSecretOwnerUid(
  input: Record<string, unknown>,
  parsed: TopomareDeploymentEnv & { NODE_ENV: string }
): number | undefined {
  if (
    parsed.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE === ''
    && parsed.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE === ''
    && parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE === ''
  ) {
    return undefined;
  }
  const releaseMode = String(
    input.WABP_RELEASE_MODE ?? process.env.WABP_RELEASE_MODE ?? ''
  ).trim();
  if (!['', 'local-rehearsal', 'production'].includes(releaseMode)) {
    throw new Error('WABP_RELEASE_MODE is invalid for Topomare MFA WhatsApp secret ownership.');
  }
  if (releaseMode === 'production' || (releaseMode === '' && parsed.NODE_ENV === 'production')) {
    return 0;
  }
  if (releaseMode === 'local-rehearsal') {
    return readStrictReceiverReceiptOwner(
      parsed.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE,
      parsed.TOPOMARE_MFA_WHATSAPP_CONFIG_GID
    );
  }
  return process.getuid?.();
}

function readStrictReceiverReceiptOwner(
  filePath: string,
  expectedGroupId: number | undefined
): number {
  if (
    expectedGroupId === undefined
    || filePath.trim() !== filePath
    || !isAbsolute(filePath)
    || normalize(filePath) !== filePath
  ) {
    throw new Error('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE has invalid ownership metadata.');
  }
  let descriptor: number | undefined;
  try {
    const pathStat = lstatSync(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) throw new Error('not a regular file');
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || opened.dev !== pathStat.dev
      || opened.ino !== pathStat.ino
      || (opened.mode & 0o777) !== 0o440
      || (opened.mode & 0o7000) !== 0
      || opened.gid !== expectedGroupId
      || opened.size < 1
      || opened.size > 64_000
    ) {
      throw new Error('unsafe receipt metadata');
    }
    return opened.uid;
  } catch {
    throw new Error('TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE ownership is unavailable or unsafe.');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
