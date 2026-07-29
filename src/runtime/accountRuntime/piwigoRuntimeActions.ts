import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../platform/config/runtimeConfig';
import { prisma } from '../../platform/db/prisma';
import type { I18nService, TranslateFn } from '../../platform/i18n';
import type { BotJobQueue } from '../../platform/jobs/queue';
import { enqueuePluginJob } from '../../platform/jobs/queue';
import type { PluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import { PrismaPluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import type { TransportAdapter } from '../../platform/transport/transportTypes';
import { resolveWhatsAppAccountId, resolveRuntimeBindingId } from '../../platform/tenancy/accountTenant';
import { defaultPiwigoAnnouncementGroupWidForScope } from '../../plugins/official/piwigo-gallery/announcementDefaults';
import { parsePiwigoGalleryConfig } from '../../plugins/official/piwigo-gallery/config';
import {
  linkChoiceCountForScopes,
  listConfiguredPiwigoGalleryEligibleScopes
} from '../../plugins/official/piwigo-gallery/eligibility';
import {
  PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
  PIWIGO_GALLERY_PLUGIN_ID
} from '../../plugins/official/piwigo-gallery/manifest';
import { piwigoGalleryMessages } from '../../plugins/official/piwigo-gallery/messages';
import {
  getAlbumAnnouncementByDedupeKey,
  saveAlbumAnnouncement,
  saveLinkRequest
} from '../../plugins/official/piwigo-gallery/store';

const WHATSAPP_REGISTRATION_OTP_EXPIRY_MS = 10 * 60 * 1000;
const WHATSAPP_REGISTRATION_OTP_MAX_ATTEMPTS = 5;

const schemas = {
  whatsappLinkRequestStart: z.object({
    requestId: z.string().trim().min(1),
    requestToken: z.string().trim().min(1),
    phone: z.string().trim().min(1),
    username: z.string().trim().min(1).max(100),
    siteLabel: z.string().trim().min(1).max(120).default('Piwigo'),
    expiresInMinutes: z.number().int().min(1).max(60).default(10)
  }),
  whatsappRegistrationOtpStart: z.object({
    phone: z.string().trim().min(1),
    displayName: z.string().trim().max(100).optional()
  }),
  whatsappRegistrationOtpVerify: z.object({
    requestId: z.string().trim().min(1),
    otp: z.string().trim().regex(/^\d{6}$/)
  }),
  authCodeSend: z.object({
    whatsappJid: z.string().trim().regex(/^[^\s@]+@(c\.us|lid)$/i),
    purpose: z.enum(['password_reset', 'login_otp', 'trusted_device']),
    code: z.string().trim().regex(/^\d{6}$/),
    username: z.string().trim().min(1).max(100).optional(),
    expiresInMinutes: z.number().int().min(1).max(60).default(10),
    scopeId: z.string().trim().min(1),
    ip: z.string().trim().max(80).optional(),
    location: z.string().trim().max(120).optional(),
    deviceName: z.string().trim().max(120).optional()
  }),
  eligibleScopesResolve: z.object({
    whatsappJid: z.string().trim().optional(),
    phone: z.string().trim().optional()
  }).refine((value) => Boolean(value.whatsappJid || value.phone), 'whatsappJid or phone is required'),
  albumUploadObserved: z.object({
    eventId: z.string().trim().min(1).max(160),
    scopeId: z.string().trim().min(1),
    albumId: z.union([z.string().trim().min(1), z.number().int().positive()]).optional(),
    albumName: z.string().trim().min(1).max(200),
    siteLabel: z.string().trim().min(1).max(120),
    userDisplayName: z.string().trim().min(1).max(120),
    observedAt: z.string().trim().datetime().optional(),
    files: z.array(z.object({
      imageId: z.number().int().positive().optional(),
      fileId: z.string().trim().min(1).max(160).optional(),
      downloadToken: z.string().trim().min(1).max(512).optional(),
      filename: z.string().trim().min(1).max(255),
      mimeType: z.string().trim().min(1).max(120)
    }).strict().refine((file) => file.imageId !== undefined || Boolean(file.fileId || file.downloadToken), {
      message: 'imageId, fileId, or downloadToken is required'
    })).min(1).max(50)
  }).strict()
};

const PIWIGO_AUTH_CODE_PURPOSE_KEYS: Record<z.infer<typeof schemas.authCodeSend>['purpose'], string> = {
  password_reset: 'official.piwigo-gallery.authCode.passwordReset',
  login_otp: 'official.piwigo-gallery.authCode.loginOtp',
  trusted_device: 'official.piwigo-gallery.authCode.trustedDevice'
};

function formatRegistrationOtpMessage(t: TranslateFn, otp: string): string {
  return t('official.piwigo-gallery.registrationOtp', { otp });
}

function formatPiwigoAuthCodeMessage(t: TranslateFn, input: z.infer<typeof schemas.authCodeSend>): string {
  const lines = [
    t('official.piwigo-gallery.authCode.header', { code: input.code }),
    '',
    t(PIWIGO_AUTH_CODE_PURPOSE_KEYS[input.purpose])
  ];

  if (input.username) {
    lines.push(t('official.piwigo-gallery.authCode.account', { username: input.username }));
  }
  if (input.deviceName) {
    lines.push(t('official.piwigo-gallery.authCode.device', { deviceName: input.deviceName }));
  }
  if (input.ip || input.location) {
    lines.push(t('official.piwigo-gallery.authCode.request', {
      ip: input.ip ?? t('official.piwigo-gallery.authCode.unknownIp'),
      location: input.location ?? t('official.piwigo-gallery.authCode.unknownLocation')
    }));
  }
  lines.push(
    '',
    t('official.piwigo-gallery.authCode.expires', { minutes: String(input.expiresInMinutes) }),
    t('official.piwigo-gallery.authCode.ignore')
  );
  return lines.join('\n');
}

export class PiwigoRuntimeActions {
  private readonly dataStore: PluginDataStore;
  private readonly whatsAppAccountId: string;

  constructor(private readonly input: {
    transport: TransportAdapter;
    db?: PrismaClient | undefined;
    whatsAppAccountId?: string | undefined;
    dataStore?: PluginDataStore | undefined;
    queue?: BotJobQueue | undefined;
    configForScope?: ((scopeId: string) => Promise<Record<string, unknown>>) | undefined;
    groupBelongsToScope?: ((scopeId: string, groupWid: string) => Promise<boolean>) | undefined;
    config?: Pick<AppConfig, 'PIWIGO_GALLERY_DEFAULT_BASE_URL' | 'PIWIGO_GALLERY_DEFAULT_BOT_SECRET'> | undefined;
    i18n?: Pick<I18nService, 'translatorForIdentity'> | undefined;
  }) {
    this.whatsAppAccountId = resolveWhatsAppAccountId(input.whatsAppAccountId);
    this.dataStore = input.dataStore ?? new PrismaPluginDataStore(PIWIGO_GALLERY_PLUGIN_ID, input.db ?? prisma);
  }

  handles(actionId: string): boolean {
    return [
      'piwigo.whatsappLinkRequest.start',
      'piwigo.whatsappRegistrationOtp.start',
      'piwigo.whatsappRegistrationOtp.verify',
      'piwigo.authCode.send',
      'piwigo.eligibleScopes.resolve',
      'piwigo.albumUploadObserved'
    ].includes(actionId);
  }

  async execute(actionId: string, body: unknown): Promise<unknown> {
    switch (actionId) {
      case 'piwigo.whatsappLinkRequest.start':
        return this.startWhatsappLinkRequest(schemas.whatsappLinkRequestStart.parse(body));
      case 'piwigo.whatsappRegistrationOtp.start':
        return this.startRegistrationOtp(schemas.whatsappRegistrationOtpStart.parse(body));
      case 'piwigo.whatsappRegistrationOtp.verify':
        return this.verifyRegistrationOtp(schemas.whatsappRegistrationOtpVerify.parse(body));
      case 'piwigo.authCode.send':
        return this.sendAuthCode(schemas.authCodeSend.parse(body));
      case 'piwigo.eligibleScopes.resolve':
        return this.resolveEligibleScopes(schemas.eligibleScopesResolve.parse(body));
      case 'piwigo.albumUploadObserved':
        return this.observeAlbumUpload(schemas.albumUploadObserved.parse(body));
      default:
        throw httpError(404, `Unknown Piwigo runtime action: ${actionId}`);
    }
  }

  private async startWhatsappLinkRequest(
    input: z.infer<typeof schemas.whatsappLinkRequestStart>
  ): Promise<{ requestId: string; whatsappJid: string; expiresInMinutes: number; eligibleScopeCount: number }> {
    const wid = await resolveKnownWhatsAppRegistrationWid(input.phone, this.input.transport);
    const scopes = await this.eligibleScopesForWid(wid);
    if (scopes.length === 0) {
      throw httpError(403, 'WhatsApp identity is not a member of a Piwigo-enabled group.');
    }
    const linkChoiceCount = linkChoiceCountForScopes(scopes);
    const whatsappAliases = await this.input.transport.getContactAliases(wid).catch(() => [wid]);

    const now = new Date();
    await saveLinkRequest(this.dataStore, {
      requestId: input.requestId,
      requestToken: input.requestToken.toUpperCase(),
      phone: input.phone,
      whatsappJid: wid,
      whatsappAliases,
      siteLabel: input.siteLabel,
      linkChoiceCount,
      scopeOptions: scopes.map((scope) => ({
        scopeId: scope.scopeId,
        label: scope.label
      })),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.expiresInMinutes * 60_000).toISOString()
    });

    await this.input.transport.sendText(
      wid,
      formatWhatsappLinkRequestMessage(
        await this.piwigoTranslator(wid, scopes[0]?.scopeId),
        input.username,
        input.siteLabel,
        linkChoiceCount
      )
    );
    return {
      requestId: input.requestId,
      whatsappJid: wid,
      expiresInMinutes: input.expiresInMinutes,
      eligibleScopeCount: scopes.length
    };
  }

  private async startRegistrationOtp(
    input: z.infer<typeof schemas.whatsappRegistrationOtpStart>
  ): Promise<{ requestId: string; expiresInMinutes: number }> {
    await this.pruneExpiredRegistrationOtps();
    const wid = await resolveKnownWhatsAppRegistrationWid(input.phone, this.input.transport);
    const otp = String(randomInt(100000, 1000000));
    const requestId = randomUUID();
    const expiresAt = new Date(Date.now() + WHATSAPP_REGISTRATION_OTP_EXPIRY_MS);

    await this.input.transport.sendText(wid, formatRegistrationOtpMessage(await this.piwigoTranslator(wid), otp));
    await this.dataStore.set(registrationOtpKey(requestId), {
      requestId,
      wid,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      otpHash: hashRegistrationOtp(requestId, otp),
      expiresAt: expiresAt.toISOString(),
      attempts: 0
    } satisfies WhatsappRegistrationOtpRequest);

    return {
      requestId,
      expiresInMinutes: Math.ceil(WHATSAPP_REGISTRATION_OTP_EXPIRY_MS / 60000)
    };
  }

  private async verifyRegistrationOtp(
    input: z.infer<typeof schemas.whatsappRegistrationOtpVerify>
  ): Promise<{ whatsappJid: string; displayName?: string | undefined }> {
    await this.pruneExpiredRegistrationOtps();
    const request = await this.dataStore.get<WhatsappRegistrationOtpRequest>(registrationOtpKey(input.requestId));
    if (!request) {
      throw httpError(404, 'Invalid or expired WhatsApp registration code.');
    }

    if (new Date(request.expiresAt).getTime() < Date.now()) {
      await this.dataStore.delete(registrationOtpKey(input.requestId));
      throw httpError(410, 'WhatsApp registration code expired.');
    }

    const attempts = request.attempts + 1;
    if (!registrationOtpMatches(request.otpHash, hashRegistrationOtp(input.requestId, input.otp))) {
      if (attempts >= WHATSAPP_REGISTRATION_OTP_MAX_ATTEMPTS) {
        await this.dataStore.delete(registrationOtpKey(input.requestId));
      } else {
        await this.dataStore.set(registrationOtpKey(input.requestId), { ...request, attempts });
      }
      throw httpError(401, 'Invalid WhatsApp registration code.');
    }

    await this.dataStore.delete(registrationOtpKey(input.requestId));
    return {
      whatsappJid: request.wid,
      ...(request.displayName ? { displayName: request.displayName } : {})
    };
  }

  private async sendAuthCode(
    input: z.infer<typeof schemas.authCodeSend>
  ): Promise<{ sent: true; whatsappJid: string; purpose: z.infer<typeof schemas.authCodeSend>['purpose'] }> {
    await this.assertCurrentScope(input.scopeId);
    const whatsappJid = input.whatsappJid.toLowerCase();
    await this.input.transport.sendText(
      whatsappJid,
      formatPiwigoAuthCodeMessage(await this.piwigoTranslator(whatsappJid, input.scopeId), { ...input, whatsappJid })
    );
    return {
      sent: true,
      whatsappJid,
      purpose: input.purpose
    };
  }

  private async resolveEligibleScopes(
    input: z.infer<typeof schemas.eligibleScopesResolve>
  ): Promise<{ whatsappJid: string; scopes: Array<{ scopeId: string; label: string }> }> {
    const wid = input.whatsappJid ?? await resolveKnownWhatsAppRegistrationWid(input.phone!, this.input.transport);
    const scopes = await this.eligibleScopesForWid(wid);
    return {
      whatsappJid: wid,
      scopes: scopes.map((scope) => ({
        scopeId: scope.scopeId,
        label: scope.label
      }))
    };
  }

  private async observeAlbumUpload(
    input: z.infer<typeof schemas.albumUploadObserved>
  ): Promise<{ accepted: boolean; duplicate: boolean; announcementId?: string | undefined; announceAt?: string | undefined; reason?: string | undefined }> {
    if (!this.input.queue) {
      throw httpError(503, 'Piwigo album announcements require the runtime job queue.');
    }
    await this.assertCurrentScope(input.scopeId);

    const config = parsePiwigoGalleryConfig(await this.configForScope(input.scopeId));
    if (!config.newAlbumAnnouncementsEnabled) {
      return { accepted: false, duplicate: false, reason: 'new album announcements are disabled for this scope' };
    }
    const announcementGroupWid = config.announcementGroupWid ||
      await this.defaultAnnouncementGroupWidForScope(input.scopeId);
    if (!announcementGroupWid) {
      return { accepted: false, duplicate: false, reason: 'announcementGroupWid is not configured for this scope' };
    }
    if (!(await this.announcementGroupBelongsToScope(input.scopeId, announcementGroupWid))) {
      return { accepted: false, duplicate: false, reason: 'announcementGroupWid does not belong to the callback scope' };
    }

    const albumId = input.albumId !== undefined ? String(input.albumId) : undefined;
    const dedupeKey = `${input.eventId}:${albumId ?? 'album'}`;
    const existing = await getAlbumAnnouncementByDedupeKey(this.dataStore, input.scopeId, dedupeKey);
    if (existing) {
      return {
        accepted: existing.status === 'pending',
        duplicate: true,
        announcementId: existing.id,
        announceAt: existing.announceAt
      };
    }

    const observedAt = input.observedAt ?? new Date().toISOString();
    const announceAt = new Date(Math.max(
      Date.now(),
      new Date(observedAt).getTime() + config.newAlbumAnnouncementDelayMinutes * 60_000
    )).toISOString();
    const announcementId = randomUUID();
    await saveAlbumAnnouncement(this.dataStore, {
      id: announcementId,
      dedupeKey,
      scopeId: input.scopeId,
      ...(albumId ? { albumId } : {}),
      albumName: input.albumName,
      siteLabel: input.siteLabel,
      userDisplayName: input.userDisplayName,
      files: input.files.map((file) => ({
        ...(file.imageId !== undefined ? { imageId: file.imageId } : {}),
        ...(file.fileId ? { fileId: file.fileId } : {}),
        ...(file.downloadToken ? { downloadToken: file.downloadToken } : {}),
        filename: file.filename,
        mimeType: file.mimeType
      })),
      observedAt,
      announceAt,
      status: 'pending'
    });
    await enqueuePluginJob(this.input.queue, {
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      scopeId: input.scopeId,
      groupWid: announcementGroupWid,
      runAt: new Date(announceAt),
      payload: { announcementId },
      dedupeKey: `${PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB}:${announcementId}`
    });

    return {
      accepted: true,
      duplicate: false,
      announcementId,
      announceAt
    };
  }

  private eligibleScopesForWid(wid: string) {
    return listConfiguredPiwigoGalleryEligibleScopes(wid, {
      db: this.input.db ?? prisma,
      whatsAppAccountId: this.whatsAppAccountId,
      defaultPiwigoBaseUrl: this.input.config?.PIWIGO_GALLERY_DEFAULT_BASE_URL,
      defaultPiwigoBotSecret: this.input.config?.PIWIGO_GALLERY_DEFAULT_BOT_SECRET
    });
  }

  private async configForScope(scopeId: string): Promise<Record<string, unknown>> {
    return this.input.configForScope?.(scopeId) ?? {};
  }

  private async assertCurrentScope(scopeId: string): Promise<void> {
    const scope = await (this.input.db ?? prisma).scope.findFirst({
      where: {
        id: scopeId,
        whatsAppAccountId: this.whatsAppAccountId
      },
      select: { id: true }
    });
    if (!scope) {
      throw httpError(404, `Unknown Piwigo scope: ${scopeId}`);
    }
  }

  private async announcementGroupBelongsToScope(scopeId: string, groupWid: string): Promise<boolean> {
    return this.input.groupBelongsToScope?.(scopeId, groupWid) ?? true;
  }

  private async defaultAnnouncementGroupWidForScope(scopeId: string): Promise<string | undefined> {
    return defaultPiwigoAnnouncementGroupWidForScope({
      db: this.input.db ?? prisma,
      runtimeBindingId: resolveRuntimeBindingId(undefined, this.whatsAppAccountId),
      scopeId
    }).catch(() => undefined);
  }

  private async pruneExpiredRegistrationOtps(): Promise<void> {
    // PluginDataStore does not expose a prefix scan; expired records are pruned on direct use.
  }

  private async piwigoTranslator(wid: string, scopeId?: string | undefined): Promise<TranslateFn> {
    return this.input.i18n?.translatorForIdentity(wid, scopeId) ?? defaultPiwigoGalleryTranslator;
  }
}

export function formatWhatsappLinkRequestMessage(
  t: TranslateFn,
  username: string,
  siteLabel: string,
  scopeCount: number
): string {
  return [
    t('official.piwigo-gallery.linkRequest', { username, siteLabel }),
    scopeCount > 1
      ? t('official.piwigo-gallery.linkRequestScopeChoice', { siteLabel })
      : undefined
  ].filter((line): line is string => Boolean(line)).join(' ');
}

function defaultPiwigoGalleryTranslator(key: string, params: Record<string, unknown> = {}): string {
  const template = piwigoGalleryMessages[key] ?? key;
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
}

interface WhatsappRegistrationOtpRequest {
  requestId: string;
  wid: string;
  displayName?: string | undefined;
  otpHash: string;
  expiresAt: string;
  attempts: number;
}

async function resolveKnownWhatsAppRegistrationWid(phone: string, transport: TransportAdapter): Promise<string> {
  const candidateWid = normalizeRegistrationPhoneWid(phone);
  if (await transport.isKnownContact(candidateWid)) {
    return candidateWid;
  }

  const aliases = await transport.getContactAliases(candidateWid);
  for (const alias of aliases) {
    if (alias && await transport.isKnownContact(alias)) {
      return alias;
    }
  }

  const candidateDigits = phoneDigitsFromWid(candidateWid);
  const contacts = await transport.getKnownContacts();
  const contact = contacts.find((row) => row.wid === candidateWid || aliases.includes(row.wid) || phoneDigitsFromWid(row.wid) === candidateDigits);
  if (contact) {
    return contact.wid;
  }

  throw httpError(404, 'WhatsApp identity is not a known bot contact.');
}

function normalizeRegistrationPhoneWid(phone: string): string {
  const trimmed = phone.trim().toLowerCase();
  if (/^\d{7,15}@c\.us$/.test(trimmed)) {
    return trimmed;
  }

  const digits = trimmed.replace(/\D/g, '');
  if (!/^\d{7,15}$/.test(digits)) {
    throw httpError(400, 'Invalid WhatsApp phone number.');
  }
  return `${digits}@c.us`;
}

function phoneDigitsFromWid(wid: string): string {
  const match = wid.toLowerCase().match(/^(\d+)@c\.us$/);
  return match?.[1] ?? '';
}

function hashRegistrationOtp(requestId: string, otp: string): string {
  return createHash('sha256').update(`${requestId}:${otp}`).digest('hex');
}

function registrationOtpMatches(expected: string, actual: string): boolean {
  return expected.length === actual.length && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function registrationOtpKey(requestId: string): string {
  return `registration-otp:${requestId}`;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}
