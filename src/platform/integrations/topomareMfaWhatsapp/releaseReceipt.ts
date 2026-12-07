import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync
} from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { z } from 'zod';
import type { TopomareMfaWhatsappRuntimeConfig } from './config';
import {
  PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256,
  piwigoGalleryUploadOnlyBoundary
} from '../piwigoGalleryCallback/contracts/uploadOnlyBoundary';

export const TOPOMARE_MFA_RUNTIME_READINESS_PATH =
  '/.well-known/topomare-mfa-runtime-readiness';
export const TOPOMARE_MFA_RUNTIME_READINESS_HOST =
  'wabp-runtime.loopback.topomare.de';
export const TOPOMARE_MFA_DELIVERY_URL =
  'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp';
export const TOPOMARE_PASSWORD_RECOVERY_DELIVERY_URL =
  'https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-password-recovery-otp';
export const TOPOMARE_LEGACY_MFA_DELIVERY_URL =
  'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-login-otp';
export const TOPOMARE_LEGACY_PASSWORD_RECOVERY_DELIVERY_URL =
  'https://mfa-delivery.internal.topomare.de:8443/v1/whatsapp/topomare-password-recovery-otp';

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u).refine(
  (value) => !/^0{64}$/u.test(value)
);

const canonicalDeliveryRoutesSchema = z.tuple([
  z.object({
    deliveryUrl: z.literal(TOPOMARE_MFA_DELIVERY_URL),
    purpose: z.literal('TOPOMARE_LOGIN_OTP'),
    idempotencyKeyFormat: z.literal('base64url-43')
  }).strict(),
  z.object({
    deliveryUrl: z.literal(TOPOMARE_PASSWORD_RECOVERY_DELIVERY_URL),
    purpose: z.literal('TOPOMARE_PASSWORD_RECOVERY_OTP'),
    idempotencyKeyFormat: z.literal('password-recovery-plus-base64url-43')
  }).strict()
]);

const legacyDeliveryRoutesSchema = z.tuple([
  z.object({
    deliveryUrl: z.literal(TOPOMARE_LEGACY_MFA_DELIVERY_URL),
    purpose: z.literal('TOPOMARE_LOGIN_OTP'),
    idempotencyKeyFormat: z.literal('base64url-43')
  }).strict(),
  z.object({
    deliveryUrl: z.literal(TOPOMARE_LEGACY_PASSWORD_RECOVERY_DELIVERY_URL),
    purpose: z.literal('TOPOMARE_PASSWORD_RECOVERY_OTP'),
    idempotencyKeyFormat: z.literal('password-recovery-plus-base64url-43')
  }).strict()
]);

const componentEvidenceSchema = z.object({
  deliveryRoutes: z.union([
    canonicalDeliveryRoutesSchema,
    legacyDeliveryRoutesSchema
  ]),
  requestSchemaVersion: z.literal(2),
  acceptedLocales: z.tuple([z.literal('pt-PT'), z.literal('en')]),
  authorization: z.literal('bearer-private-file'),
  recipientFormat: z.literal('e164'),
  codeFormat: z.literal('ascii-8-digits'),
  expiresInSeconds: z.literal(300),
  successStatus: z.literal(204),
  imageManifestSha256: sha256Schema,
  piwigoGalleryBoundaryContractId: z.literal(
    piwigoGalleryUploadOnlyBoundary.contractId
  ),
  piwigoGalleryBoundarySha256: z.literal(
    PIWIGO_GALLERY_UPLOAD_ONLY_BOUNDARY_SHA256
  )
}).strict();

const releaseReceiptBodySchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('topomare-external-runtime-release'),
  component: z.literal('wabp-mfa-sender'),
  releaseId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
  version: z.string().regex(/^[1-9][0-9]*\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/u),
  loopbackOrigin: z.literal('http://127.0.0.1:3220'),
  readinessHost: z.literal(TOPOMARE_MFA_RUNTIME_READINESS_HOST),
  readinessPath: z.literal(TOPOMARE_MFA_RUNTIME_READINESS_PATH),
  artifactSha256: sha256Schema,
  configurationSha256: sha256Schema,
  componentEvidence: componentEvidenceSchema,
  generatedAt: z.string().refine((value) => {
    try {
      return new Date(value).toISOString() === value;
    } catch {
      return false;
    }
  })
}).strict();

const releaseReceiptSchema = releaseReceiptBodySchema.extend({
  receiptSha256: sha256Schema
}).strict();

export const topomareMfaRuntimeReadinessSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('topomare-external-runtime-readiness'),
  component: z.literal('wabp-mfa-sender'),
  releaseReceiptSha256: sha256Schema,
  artifactSha256: sha256Schema,
  configurationSha256: sha256Schema,
  componentEvidenceSha256: sha256Schema
}).strict();

export type TopomareMfaRuntimeReadiness = z.infer<typeof topomareMfaRuntimeReadinessSchema>;

export interface TopomareMfaReleaseEnvironment {
  WABP_MANAGED_RUNTIME_LAUNCH_MODE?: string | undefined;
  WABP_RELEASE_MODE?: string | undefined;
  WABP_RELEASE_SOURCE_COMMIT?: string | undefined;
  WABP_RELEASE_IMAGE_MANIFEST_SHA256?: string | undefined;
}

export interface TopomareMfaReleaseBinding {
  readiness(): TopomareMfaRuntimeReadiness;
}

export function loadTopomareMfaReleaseBinding(input: {
  config: TopomareMfaWhatsappRuntimeConfig;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  releaseEnvironment: TopomareMfaReleaseEnvironment;
}): TopomareMfaReleaseBinding {
  verifyInstalledReceipt(input);
  return {
    // Re-read the mounted evidence for every readiness probe so an altered,
    // replaced, missing, or newly unsafe receipt fails the live check closed.
    readiness: () => verifyInstalledReceipt(input)
  };
}

function verifyInstalledReceipt(input: {
  config: TopomareMfaWhatsappRuntimeConfig;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  releaseEnvironment: TopomareMfaReleaseEnvironment;
}): TopomareMfaRuntimeReadiness {
  if (
    input.releaseEnvironment.WABP_MANAGED_RUNTIME_LAUNCH_MODE !== 'release'
    || !['local-rehearsal', 'production'].includes(
      input.releaseEnvironment.WABP_RELEASE_MODE ?? ''
    )
  ) {
    throw new Error('Topomare MFA WhatsApp receiver requires a release-managed runtime.');
  }
  const installed = readCanonicalPrivateReceipt(
    input.config.runtimeReceiptFile,
    input.config.configGroupId,
    input.releaseEnvironment.WABP_RELEASE_MODE === 'production' ? 0 : undefined
  );
  const parsed = releaseReceiptSchema.parse(installed.value);
  if (installed.ownerUid !== input.config.secretOwnerUid) {
    throw new Error('Topomare MFA WhatsApp release receipt and secret-file owners differ.');
  }
  const { receiptSha256, ...body } = parsed;
  if (sha256Canonical(body) !== receiptSha256) {
    throw new Error('Topomare MFA WhatsApp release receipt self-digest is invalid.');
  }
  if (parsed.componentEvidence.imageManifestSha256 !== parsed.artifactSha256) {
    throw new Error('Topomare MFA WhatsApp artifact evidence is inconsistent.');
  }

  const expectedArtifact = normalizeReleaseDigest(
    input.releaseEnvironment.WABP_RELEASE_IMAGE_MANIFEST_SHA256
  );
  if (parsed.artifactSha256 !== expectedArtifact) {
    throw new Error('Topomare MFA WhatsApp release receipt does not bind the running image manifest.');
  }
  if (parsed.sourceCommit !== input.releaseEnvironment.WABP_RELEASE_SOURCE_COMMIT) {
    throw new Error('Topomare MFA WhatsApp release receipt does not bind the running source commit.');
  }
  const configurationSha256 = sha256Canonical(topomareMfaRuntimeConfigurationProjection(input));
  if (parsed.configurationSha256 !== configurationSha256) {
    throw new Error('Topomare MFA WhatsApp release receipt does not bind the running receiver configuration.');
  }

  const canonicalBytes = Buffer.from(`${JSON.stringify(sortValue(parsed), null, 2)}\n`, 'utf8');
  if (!installed.bytes.equals(canonicalBytes)) {
    throw new Error('Topomare MFA WhatsApp release receipt bytes are not canonical.');
  }
  return topomareMfaRuntimeReadinessSchema.parse({
    schemaVersion: 1,
    kind: 'topomare-external-runtime-readiness',
    component: 'wabp-mfa-sender',
    releaseReceiptSha256: receiptSha256,
    artifactSha256: parsed.artifactSha256,
    configurationSha256,
    componentEvidenceSha256: sha256Canonical(parsed.componentEvidence)
  });
}

export function topomareMfaRuntimeConfigurationProjection(input: {
  config: TopomareMfaWhatsappRuntimeConfig;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
}): unknown {
  return {
    accountRuntimeHostPort: input.config.accountRuntimeHostPort,
    // Only a crew sender carries the key, so every receipt issued before crew failover keeps its digest.
    ...(input.config.loopbackRelay ? { loopbackRelay: input.config.loopbackRelay } : {}),
    authorization: 'bearer-private-file',
    bearerTokenFile: input.config.bearerTokenFile,
    configGroupId: input.config.configGroupId,
    fingerprintKeyId: input.config.fingerprintKeyId,
    fingerprintKeyNamespace: input.config.fingerprintKeyNamespace,
    fingerprintKeyFile: input.config.fingerprintKeyFile,
    acceptedLocales: ['pt-PT', 'en'],
    deliveryRoutes: [
      {
        idempotencyKeyFormat: 'base64url-43',
        path: '/v1/whatsapp/topomare-login-otp',
        purpose: 'TOPOMARE_LOGIN_OTP'
      },
      {
        idempotencyKeyFormat: 'password-recovery-plus-base64url-43',
        path: '/v1/whatsapp/topomare-password-recovery-otp',
        purpose: 'TOPOMARE_PASSWORD_RECOVERY_OTP'
      }
    ],
    rateLimits: {
      account: input.config.accountLimit,
      recipient: input.config.recipientLimit,
      windowSeconds: input.config.rateWindowMs / 1_000
    },
    requestSchemaVersion: 2,
    runtimeReceiptFile: input.config.runtimeReceiptFile,
    runtimeBindingId: input.runtimeBindingId,
    secretOwnerUid: input.config.secretOwnerUid,
    sendTimeoutMs: input.config.sendTimeoutMs,
    successStatus: 204,
    whatsAppAccountId: input.whatsAppAccountId,
    whatsAppSessionId: input.whatsAppSessionId
  };
}

function readCanonicalPrivateReceipt(
  filePath: string,
  expectedGroupId: number,
  expectedOwnerId?: number | undefined
): { bytes: Buffer; ownerUid: number; value: unknown } {
  if (!filePath || filePath.trim() !== filePath || !isAbsolute(filePath) || normalize(filePath) !== filePath) {
    throw new Error('Topomare MFA WhatsApp release receipt path is invalid.');
  }
  let descriptor: number | undefined;
  try {
    const pathStat = lstatSync(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) throw new Error('not a regular file');
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    const permissions = before.mode & 0o777;
    if (
      !before.isFile()
      || before.nlink !== 1
      || before.dev !== pathStat.dev
      || before.ino !== pathStat.ino
      || permissions !== 0o440
      || before.gid !== expectedGroupId
      || (expectedOwnerId !== undefined && before.uid !== expectedOwnerId)
      || (before.mode & 0o7000) !== 0
      || before.size < 1
      || before.size > 64_000
    ) {
      throw new Error('unsafe release receipt metadata');
    }
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
      || bytes.byteLength !== before.size
    ) {
      throw new Error('release receipt changed while being read');
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { bytes, ownerUid: before.uid, value: JSON.parse(decoded) as unknown };
  } catch {
    throw new Error('Topomare MFA WhatsApp release receipt is unavailable, malformed, or unsafe.');
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function normalizeReleaseDigest(value: string | undefined): string {
  const normalized = value?.startsWith('sha256:') ? value.slice(7) : value ?? '';
  if (!/^[a-f0-9]{64}$/u.test(normalized) || /^0{64}$/u.test(normalized)) {
    throw new Error('WABP release image-manifest digest is unavailable or invalid.');
  }
  return normalized;
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortValue(value)), 'utf8')
    .digest('hex');
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}
