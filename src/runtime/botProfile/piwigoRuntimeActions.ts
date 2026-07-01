import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import type { PluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import { PrismaPluginDataStore } from '../../platform/pluginRuntime/manager/pluginDataStore';
import type { TransportAdapter } from '../../platform/transport/transportTypes';
import { resolveBotProfileId } from '../../platform/tenancy/botProfileTenant';
import {
  listConfiguredPiwigoGalleryEligibleScopes
} from '../../plugins/official/piwigo-gallery/eligibility';
import { PIWIGO_GALLERY_PLUGIN_ID } from '../../plugins/official/piwigo-gallery/manifest';
import { saveLinkRequest } from '../../plugins/official/piwigo-gallery/store';

const WHATSAPP_REGISTRATION_OTP_EXPIRY_MS = 10 * 60 * 1000;
const WHATSAPP_REGISTRATION_OTP_MAX_ATTEMPTS = 5;

const WHATSAPP_REGISTRATION_OTP_MESSAGE = (otp: string) =>
  `Codigo Piwigo: ${otp}\n\nIntroduz este codigo na pagina de registo Piwigo. Expira em 10 minutos.`;

const WHATSAPP_LINK_REQUEST_MESSAGE = (username: string, token: string, expiresInMinutes: number, scopeCount: number) => [
  `Pedido para ligar este WhatsApp a conta Piwigo "${username}".`,
  '',
  'Para aceitar, responde:',
  `/confirm gallery ${token}`,
  '',
  'Para recusar, responde:',
  `/deny gallery ${token}`,
  '',
  scopeCount > 1
    ? 'Depois de aceitares, volta ao Piwigo para escolher o grupo associado a esta ligacao.'
    : undefined,
  `Expira em ${expiresInMinutes} minutos.`
].filter((line): line is string => line !== undefined).join('\n');

const schemas = {
  whatsappLinkRequestStart: z.object({
    requestId: z.string().trim().min(1),
    requestToken: z.string().trim().min(1),
    phone: z.string().trim().min(1),
    username: z.string().trim().min(1).max(100),
    expiresInMinutes: z.number().int().min(1).max(60).default(10),
    piwigoBaseUrl: z.string().trim().url().optional()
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
    piwigoBaseUrl: z.string().trim().url().optional(),
    ip: z.string().trim().max(80).optional(),
    location: z.string().trim().max(120).optional(),
    deviceName: z.string().trim().max(120).optional()
  }),
  eligibleScopesResolve: z.object({
    whatsappJid: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    piwigoBaseUrl: z.string().trim().url().optional()
  }).refine((value) => Boolean(value.whatsappJid || value.phone), 'whatsappJid or phone is required')
};

const PIWIGO_AUTH_CODE_PURPOSE_LABELS: Record<z.infer<typeof schemas.authCodeSend>['purpose'], string> = {
  password_reset: 'redefinir a palavra-passe',
  login_otp: 'entrar no Piwigo',
  trusted_device: 'confiar neste dispositivo'
};

function formatPiwigoAuthCodeMessage(input: z.infer<typeof schemas.authCodeSend>): string {
  const lines = [
    `Codigo Piwigo: ${input.code}`,
    '',
    `Usa este codigo para ${PIWIGO_AUTH_CODE_PURPOSE_LABELS[input.purpose]}.`
  ];

  if (input.username) {
    lines.push(`Conta: ${input.username}`);
  }
  if (input.deviceName) {
    lines.push(`Dispositivo: ${input.deviceName}`);
  }
  if (input.ip || input.location) {
    lines.push(`Pedido: ${input.ip ?? 'IP desconhecido'} / ${input.location ?? 'local desconhecido'}`);
  }
  if (input.piwigoBaseUrl) {
    lines.push(`Galeria: ${input.piwigoBaseUrl}`);
  }

  lines.push('', `Expira em ${input.expiresInMinutes} minutos.`, 'Se nao foste tu, ignora esta mensagem.');
  return lines.join('\n');
}

export class PiwigoRuntimeActions {
  private readonly dataStore: PluginDataStore;
  private readonly botProfileId: string;

  constructor(private readonly input: {
    transport: TransportAdapter;
    db?: PrismaClient | undefined;
    botProfileId?: string | undefined;
    dataStore?: PluginDataStore | undefined;
  }) {
    this.botProfileId = resolveBotProfileId(input.botProfileId);
    this.dataStore = input.dataStore ?? new PrismaPluginDataStore(PIWIGO_GALLERY_PLUGIN_ID, input.db ?? prisma);
  }

  handles(actionId: string): boolean {
    return [
      'piwigo.whatsappLinkRequest.start',
      'piwigo.whatsappRegistrationOtp.start',
      'piwigo.whatsappRegistrationOtp.verify',
      'piwigo.authCode.send',
      'piwigo.eligibleScopes.resolve'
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
      default:
        throw httpError(404, `Unknown Piwigo runtime action: ${actionId}`);
    }
  }

  private async startWhatsappLinkRequest(
    input: z.infer<typeof schemas.whatsappLinkRequestStart>
  ): Promise<{ requestId: string; whatsappJid: string; expiresInMinutes: number; eligibleScopeCount: number }> {
    const wid = await resolveKnownWhatsAppRegistrationWid(input.phone, this.input.transport);
    const scopes = await this.eligibleScopesForWid(wid, input.piwigoBaseUrl);
    if (scopes.length === 0) {
      throw httpError(403, 'WhatsApp identity is not a member of a Piwigo-enabled group.');
    }

    const now = new Date();
    await saveLinkRequest(this.dataStore, {
      requestId: input.requestId,
      requestToken: input.requestToken.toUpperCase(),
      whatsappJid: wid,
      ...(input.piwigoBaseUrl ? { piwigoBaseUrl: input.piwigoBaseUrl } : {}),
      scopeOptions: scopes.map((scope) => ({
        scopeId: scope.scopeId,
        label: scope.label
      })),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.expiresInMinutes * 60_000).toISOString()
    });

    await this.input.transport.sendText(
      wid,
      WHATSAPP_LINK_REQUEST_MESSAGE(input.username, input.requestToken.toUpperCase(), input.expiresInMinutes, scopes.length)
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

    await this.input.transport.sendText(wid, WHATSAPP_REGISTRATION_OTP_MESSAGE(otp));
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
    const whatsappJid = input.whatsappJid.toLowerCase();
    await this.input.transport.sendText(whatsappJid, formatPiwigoAuthCodeMessage({ ...input, whatsappJid }));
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
    const scopes = await this.eligibleScopesForWid(wid, input.piwigoBaseUrl);
    return {
      whatsappJid: wid,
      scopes: scopes.map((scope) => ({
        scopeId: scope.scopeId,
        label: scope.label
      }))
    };
  }

  private eligibleScopesForWid(wid: string, piwigoBaseUrl?: string | undefined) {
    return listConfiguredPiwigoGalleryEligibleScopes(wid, {
      db: this.input.db ?? prisma,
      botProfileId: this.botProfileId,
      piwigoBaseUrl
    });
  }

  private async pruneExpiredRegistrationOtps(): Promise<void> {
    // PluginDataStore does not expose a prefix scan; expired records are pruned on direct use.
  }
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
