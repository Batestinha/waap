import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PiwigoAuthMode, PiwigoLinkStatus, PiwigoUploadStatus, Prisma, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config';
import { prisma } from '../../db/prisma';
import { IdentityRepository } from '../ownerManager/identityRepository';
import { SecretStore } from '../../security/secretStore';
import { PiwigoClient } from '../../integrations/piwigo/piwigoClient';
import type { TransportAdapter } from '../../wa/transportTypes';

export class GalleryManager {
  private readonly identities: IdentityRepository;
  private readonly secrets: SecretStore;

  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma
  ) {
    this.identities = new IdentityRepository(db);
    this.secrets = new SecretStore(config);
  }

  async linkAccount(input: { actorWid: string; scopeId: string; piwigoUsername: string; secret: string }): Promise<void> {
    const identity = await this.identities.ensureIdentity(input.actorWid);
    const instance = await this.ensureInstance(input.scopeId);
    await this.db.piwigoLink.upsert({
      where: { identityId_piwigoInstanceId: { identityId: identity.id, piwigoInstanceId: instance.id } },
      create: {
        identityId: identity.id,
        piwigoInstanceId: instance.id,
        piwigoUsername: input.piwigoUsername,
        status: PiwigoLinkStatus.ACTIVE,
        encryptedSecretRef: this.secrets.encryptSecret(input.secret)
      },
      update: {
        piwigoUsername: input.piwigoUsername,
        status: PiwigoLinkStatus.ACTIVE,
        encryptedSecretRef: this.secrets.encryptSecret(input.secret),
        revokedAt: null
      }
    });
  }

  async unlinkAccount(actorWid: string, scopeId: string): Promise<number> {
    const identity = await this.identities.ensureIdentity(actorWid);
    const instance = await this.ensureInstance(scopeId);
    const result = await this.db.piwigoLink.updateMany({
      where: {
        identityId: identity.id,
        piwigoInstanceId: instance.id,
        status: PiwigoLinkStatus.ACTIVE
      },
      data: {
        status: PiwigoLinkStatus.REVOKED,
        revokedAt: new Date()
      }
    });
    return result.count;
  }

  async status(actorWid: string, scopeId: string): Promise<string> {
    const identity = await this.identities.ensureIdentity(actorWid);
    const instance = await this.ensureInstance(scopeId);
    const link = await this.db.piwigoLink.findUnique({
      where: { identityId_piwigoInstanceId: { identityId: identity.id, piwigoInstanceId: instance.id } }
    });
    return [
      `instance=${instance.displayName}`,
      `baseUrl=${instance.baseUrl}`,
      `authMode=${instance.authMode}`,
      `link=${link?.status ?? 'none'}`
    ].join('\n');
  }

  async albums(scopeId: string): Promise<string[]> {
    const client = await this.clientForScope(scopeId);
    const categories = await client.getCategories();
    return categories.map((category) => `${category.id}) ${category.name}`);
  }

  async stageUpload(input: {
    actorWid: string;
    scopeId?: string | undefined;
    groupChatId?: string | undefined;
    messageId: string;
    albumId?: string | undefined;
    transport: TransportAdapter;
  }): Promise<string> {
    const identity = await this.identities.ensureIdentity(input.actorWid);
    const media = await input.transport.downloadMedia(input.messageId);
    if (!media) {
      throw new Error('No downloadable media found. Send the original file as a WhatsApp document.');
    }

    await mkdir(this.config.MEDIA_STORAGE_DIR, { recursive: true });
    const sha256 = createHash('sha256').update(media.buffer).digest('hex');
    const filename = media.filename ?? `${sha256}`;
    const stagedPath = path.join(this.config.MEDIA_STORAGE_DIR, `${sha256}-${filename}`);
    await writeFile(stagedPath, media.buffer);

    const duplicate = await this.db.piwigoUpload.findFirst({
      where: {
        sha256,
        ...(input.scopeId ? { scopeId: input.scopeId } : {})
      }
    });
    if (duplicate) {
      return duplicate.id;
    }

    const data: Prisma.PiwigoUploadUncheckedCreateInput = {
      identityId: identity.id,
      waMsgId: input.messageId,
      sha256,
      originalFilename: filename,
      mimeType: media.mimeType,
      sizeBytes: BigInt(media.buffer.byteLength),
      status: PiwigoUploadStatus.STAGED,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      ...(input.albumId ? { albumId: input.albumId } : {})
    };
    const upload = await this.db.piwigoUpload.create({ data });
    return upload.id;
  }

  async approveUpload(uploadId: string): Promise<void> {
    await this.db.piwigoUpload.update({
      where: { id: uploadId },
      data: { status: PiwigoUploadStatus.UPLOADING }
    });
  }

  async processUpload(uploadId: string): Promise<string> {
    const upload = await this.db.piwigoUpload.findUniqueOrThrow({
      where: { id: uploadId },
      include: { identity: true }
    });
    if (upload.status === PiwigoUploadStatus.UPLOADED && upload.piwigoImageId) {
      return upload.piwigoImageId;
    }
    if (!upload.scopeId) {
      throw new Error('Piwigo upload requires a scope.');
    }
    if (!upload.albumId) {
      throw new Error('Piwigo upload requires an album ID.');
    }

    const filename = upload.originalFilename ?? upload.sha256;
    const stagedPath = path.join(this.config.MEDIA_STORAGE_DIR, `${upload.sha256}-${filename}`);

    try {
      await this.db.piwigoUpload.update({
        where: { id: uploadId },
        data: { status: PiwigoUploadStatus.UPLOADING, errorMessage: null }
      });
      const [client, buffer] = await Promise.all([
        this.clientForUpload(upload.identityId, upload.scopeId),
        readFile(stagedPath)
      ]);
      const result = await client.uploadImageSimple({
        buffer,
        filename,
        mimeType: upload.mimeType,
        albumId: upload.albumId
      });
      await this.db.piwigoUpload.update({
        where: { id: uploadId },
        data: {
          status: PiwigoUploadStatus.UPLOADED,
          piwigoImageId: result.imageId,
          errorMessage: null
        }
      });
      return result.imageId;
    } catch (error) {
      await this.db.piwigoUpload.update({
        where: { id: uploadId },
        data: {
          status: PiwigoUploadStatus.FAILED,
          errorMessage: error instanceof Error ? error.message : String(error)
        }
      });
      throw error;
    }
  }

  private async ensureInstance(scopeId: string) {
    const existing = await this.db.piwigoInstance.findFirst({ where: { scopeId } });
    if (existing) {
      return existing;
    }
    if (!this.config.PIWIGO_DEFAULT_BASE_URL) {
      throw new Error('PIWIGO_DEFAULT_BASE_URL is not configured.');
    }
    return this.db.piwigoInstance.create({
      data: {
        scopeId,
        baseUrl: this.config.PIWIGO_DEFAULT_BASE_URL,
        displayName: 'Default Piwigo',
        authMode:
          this.config.PIWIGO_DEFAULT_AUTH_MODE === 'session_login'
            ? PiwigoAuthMode.SESSION_LOGIN
            : PiwigoAuthMode.API_KEY
      }
    });
  }

  private async clientForScope(scopeId: string): Promise<PiwigoClient> {
    const instance = await this.ensureInstance(scopeId);
    const secret = instance.encryptedSecretRef ? this.secrets.decryptSecret(instance.encryptedSecretRef) : undefined;
    return new PiwigoClient({
      baseUrl: instance.baseUrl,
      authMode: instance.authMode === PiwigoAuthMode.SESSION_LOGIN ? 'session_login' : 'api_key',
      apiKey: instance.authMode === PiwigoAuthMode.API_KEY ? secret : undefined,
      password: instance.authMode === PiwigoAuthMode.SESSION_LOGIN ? secret : undefined
    });
  }

  private async clientForUpload(identityId: string, scopeId: string): Promise<PiwigoClient> {
    const instance = await this.ensureInstance(scopeId);
    const link = await this.db.piwigoLink.findUnique({
      where: { identityId_piwigoInstanceId: { identityId, piwigoInstanceId: instance.id } }
    });
    if (link && link.status !== PiwigoLinkStatus.ACTIVE) {
      throw new Error('Piwigo link is not active.');
    }
    const secretRef = link?.encryptedSecretRef ?? instance.encryptedSecretRef;
    const secret = secretRef ? this.secrets.decryptSecret(secretRef) : undefined;
    return new PiwigoClient({
      baseUrl: instance.baseUrl,
      authMode: instance.authMode === PiwigoAuthMode.SESSION_LOGIN ? 'session_login' : 'api_key',
      username: instance.authMode === PiwigoAuthMode.SESSION_LOGIN ? link?.piwigoUsername : undefined,
      apiKey: instance.authMode === PiwigoAuthMode.API_KEY ? secret : undefined,
      password: instance.authMode === PiwigoAuthMode.SESSION_LOGIN ? secret : undefined
    });
  }
}
