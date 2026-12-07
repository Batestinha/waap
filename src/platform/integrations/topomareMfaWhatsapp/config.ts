import { createHash, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../../config/runtimeConfig';

export const TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE_ENV =
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE';
export const TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE =
  '/run/wabp-topomare-mfa/bearer-token';
export const TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE =
  '/run/wabp-topomare-mfa/fingerprint-key';
export const TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE =
  '/run/wabp-topomare-mfa/runtime-release-receipt.json';
export const TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE =
  'wabp-topomare-mfa-hmac-v1' as const;

export interface TopomareMfaWhatsappConfig {
  bearerToken: string;
  fingerprintKey: string;
  fingerprintKeyNamespace: typeof TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE;
  fingerprintKeyId: string;
  recipientLimit: number;
  accountLimit: number;
  rateWindowMs: number;
  sendTimeoutMs: number;
}

export interface TopomareMfaWhatsappRuntimeConfig extends TopomareMfaWhatsappConfig {
  configGroupId: number;
  secretOwnerUid: number;
  bearerTokenFile: string;
  fingerprintKeyFile: string;
  runtimeReceiptFile: string;
  /** 3220, the attested loopback port; or, behind the crew relay (which then holds 3220), the sender's own port. */
  accountRuntimeHostPort: number;
  loopbackRelay?: 'crew' | undefined;
}

/** The attested loopback port the deployment's gateway sends sign-in code requests to. */
export const TOPOMARE_MFA_WHATSAPP_LOOPBACK_PORT = 3220;

export function topomareMfaWhatsappConfigFromAppConfig(
  config: Pick<
    AppConfig,
    | 'NODE_ENV'
    | 'TOPOMARE_MFA_WHATSAPP_CONFIG_GID'
    | 'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE'
    | 'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE'
    | 'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE'
    | 'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT'
    | 'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT'
    | 'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS'
    | 'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS'
    | 'TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY'
    | 'ACCOUNT_RUNTIME_HOST_PORT'
    | 'BOT_INTERNAL_ADMIN_TOKEN'
    | 'BOT_INTERNAL_ADMIN_TOKEN_FILE'
    | 'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE'
    | 'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE'
    | 'SECRET_ENCRYPTION_KEY'
    | 'topomareWabpGalleryServiceOidcClientSecret'
    | 'piwigoCalendarPublicationSecret'
    | 'topomareMfaWhatsappBearerToken'
    | 'topomareMfaWhatsappFingerprintKey'
    | 'topomareMfaWhatsappSecretOwnerUid'
  >
): TopomareMfaWhatsappRuntimeConfig | undefined {
  const bearerFile = config.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE;
  const fingerprintFile = config.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE;
  const receiptFile = config.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE;
  if (bearerFile === '' && fingerprintFile === '' && receiptFile === '') {
    return undefined;
  }
  if (config.TOPOMARE_MFA_WHATSAPP_CONFIG_GID === undefined) {
    throw new Error('Topomare MFA WhatsApp delivery requires a dedicated configuration group ID.');
  }
  if (config.topomareMfaWhatsappSecretOwnerUid === undefined) {
    throw new Error('Topomare MFA WhatsApp secret-file owner identity is unavailable.');
  }
  if (bearerFile === '' || fingerprintFile === '' || receiptFile === '') {
    throw new Error(
      'Topomare MFA WhatsApp bearer, fingerprint-key, and release-receipt files must be configured together.'
    );
  }
  const dedicatedFiles = [bearerFile, fingerprintFile, receiptFile];
  if (new Set(dedicatedFiles).size !== dedicatedFiles.length) {
    throw new Error('Topomare MFA WhatsApp bearer, fingerprint key, and release receipt must use distinct files.');
  }
  if (
    config.NODE_ENV === 'production'
    && (
      bearerFile !== TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE
      || fingerprintFile !== TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE
      || receiptFile !== TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE
    )
  ) {
    throw new Error('Topomare MFA WhatsApp files must use the dedicated receiver-only mount paths.');
  }
  if (config.topomareMfaWhatsappBearerToken === '') {
    throw new Error(`${TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE_ENV} did not provide a bearer token.`);
  }
  if (config.topomareMfaWhatsappFingerprintKey === '') {
    throw new Error('TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE did not provide a fingerprint key.');
  }

  const otherSecretFiles = [
    config.BOT_INTERNAL_ADMIN_TOKEN_FILE,
    config.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE,
    config.PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE
  ].filter((value) => value !== '');
  if ([bearerFile, fingerprintFile].some((file) => otherSecretFiles.includes(file))) {
    throw new Error('Topomare MFA WhatsApp secret files must not reuse another runtime secret path.');
  }
  const otherSecretValues = [
    config.BOT_INTERNAL_ADMIN_TOKEN,
    config.topomareWabpGalleryServiceOidcClientSecret,
    config.piwigoCalendarPublicationSecret,
    config.SECRET_ENCRYPTION_KEY,
  ].filter((value) => value !== '');
  if (
    secretsEqual(config.topomareMfaWhatsappBearerToken, config.topomareMfaWhatsappFingerprintKey)
    || [config.topomareMfaWhatsappBearerToken, config.topomareMfaWhatsappFingerprintKey]
      .some((secret) => otherSecretValues.some((other) => secretsEqual(secret, other)))
  ) {
    throw new Error('Topomare MFA WhatsApp secrets must be dedicated to one receiver purpose.');
  }
  if (config.TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT < config.TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT) {
    throw new Error('Topomare MFA WhatsApp account rate limit must not be lower than its recipient limit.');
  }
  const viaCrewRelay = config.TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY === true;
  const hostPort = config.ACCOUNT_RUNTIME_HOST_PORT;
  if (viaCrewRelay) {
    // The crew relay holds 3220 and forwards to the crew's senders on their own ports (crewRoles.ts).
    if (hostPort === undefined || hostPort === TOPOMARE_MFA_WHATSAPP_LOOPBACK_PORT || hostPort < 1_024) {
      throw new Error('A Topomare MFA WhatsApp sender behind the crew relay needs its own ACCOUNT_RUNTIME_HOST_PORT (not 3220).');
    }
  } else if (hostPort !== TOPOMARE_MFA_WHATSAPP_LOOPBACK_PORT) {
    throw new Error('Topomare MFA WhatsApp delivery requires ACCOUNT_RUNTIME_HOST_PORT=3220.');
  }
  return {
    bearerToken: config.topomareMfaWhatsappBearerToken,
    fingerprintKey: config.topomareMfaWhatsappFingerprintKey,
    fingerprintKeyNamespace: TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE,
    fingerprintKeyId: topomareMfaWhatsappFingerprintKeyId(
      config.topomareMfaWhatsappFingerprintKey
    ),
    recipientLimit: config.TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT,
    accountLimit: config.TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT,
    rateWindowMs: config.TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS * 1_000,
    sendTimeoutMs: config.TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS,
    configGroupId: config.TOPOMARE_MFA_WHATSAPP_CONFIG_GID,
    secretOwnerUid: config.topomareMfaWhatsappSecretOwnerUid,
    bearerTokenFile: bearerFile,
    fingerprintKeyFile: fingerprintFile,
    runtimeReceiptFile: receiptFile,
    accountRuntimeHostPort: viaCrewRelay ? hostPort! : TOPOMARE_MFA_WHATSAPP_LOOPBACK_PORT,
    ...(viaCrewRelay ? { loopbackRelay: 'crew' as const } : {})
  };
}

export function topomareMfaWhatsappFingerprintKeyId(key: string): string {
  return createHash('sha256')
    .update(TOPOMARE_MFA_WHATSAPP_FINGERPRINT_NAMESPACE, 'utf8')
    .update('\0', 'utf8')
    .update(key, 'utf8')
    .digest('hex');
}

function secretsEqual(left: string, right: string): boolean {
  const leftDigest = createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(leftDigest, rightDigest);
}
