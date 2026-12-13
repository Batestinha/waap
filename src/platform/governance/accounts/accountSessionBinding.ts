import { WhatsAppSessionState, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config/runtimeConfig';
import { prisma } from '../../db/prisma';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { IdentityAddressService } from '../../identity/identityAddressService';
import { ensureWhatsAppSession, ensureRuntimeBinding } from '../../tenancy/accountTenant';
import { ensureWhatsAppAccountForResolvedIdentity } from '../../whatsapp/accountService';

export class AccountSessionBinding {

  constructor(
    private readonly config: AppConfig,
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly identityAddresses: IdentityAddressService = new IdentityAddressService(db)
  ) {}

  async handleBotReady(botWid: string): Promise<void> {
    if (!botWid) {
      throw new Error('Cannot bind account without a current bot WhatsApp ID');
    }

    const runtimeBindingId = this.config.RUNTIME_BINDING_ID.trim();
    if (!runtimeBindingId) {
      throw new Error('Cannot bind account without RUNTIME_BINDING_ID.');
    }

    await ensureRuntimeBinding(this.db, this.config.RUNTIME_BINDING_ID, this.config.WHATSAPP_SESSION_ID, this.config.WHATSAPP_ACCOUNT_ID);
    const botIdentityAddress = await this.identityAddresses.resolveStableIdentity(botWid);
    const now = new Date();
    const existing = await this.db.whatsAppSession.findUnique({ where: { id: this.config.WHATSAPP_SESSION_ID } });

    if (!existing) {
      await ensureWhatsAppSession(this.db, this.config.WHATSAPP_SESSION_ID);
    }

    const session = existing ?? await this.db.whatsAppSession.findUniqueOrThrow({ where: { id: this.config.WHATSAPP_SESSION_ID } });
    const account = await ensureWhatsAppAccountForResolvedIdentity(
      this.db,
      botIdentityAddress,
      session.displayName ?? undefined
    );

    if (session.wid && session.wid !== botWid) {
      const previousWid = session.wid;
      const previousIdentity = await this.identityAddresses.findByWid(previousWid);
      const sameIdentityRebind = previousIdentity?.id === botIdentityAddress.identityId;
      if (!sameIdentityRebind) {
        throw new Error(
          `WhatsApp session is bound to ${previousWid}, but current WhatsApp session is ${botWid}. Refusing to start.`
        );
      }
      await this.db.whatsAppSession.update({
        where: { id: this.config.WHATSAPP_SESSION_ID },
        data: {
          wid: botWid,
          ...(account ? { account: { connect: { id: account.id } } } : {}),
          readyAt: now,
          state: WhatsAppSessionState.READY,
          lastError: null
        }
      });
      await this.db.whatsAppAccount.update({
        where: { id: this.config.WHATSAPP_ACCOUNT_ID },
        data: { lastReadyAt: now }
      });
      await this.audit.record({
        action: 'account.session.rebound.identity_alias',
        targetJson: { previousWid, botWid },
        metadataJson: { whatsAppSessionId: this.config.WHATSAPP_SESSION_ID, whatsAppAccountId: this.config.WHATSAPP_ACCOUNT_ID }
      });
      return;
    }

    const wasUnbound = !session.wid;
    await Promise.all([
      this.db.whatsAppSession.update({
        where: { id: this.config.WHATSAPP_SESSION_ID },
        data: {
          wid: session.wid ?? botWid,
          ...(account ? { account: { connect: { id: account.id } } } : {}),
          readyAt: now,
          state: WhatsAppSessionState.READY,
          lastError: null
        }
      }),
      this.db.whatsAppAccount.update({
        where: { id: this.config.WHATSAPP_ACCOUNT_ID },
        data: {
          lastReadyAt: now
        }
      }),
      this.db.runtimeBinding.update({
        where: { id: this.config.RUNTIME_BINDING_ID },
        data: { lastReadyAt: now }
      })
    ]);
    if (wasUnbound) {
      await this.audit.record({
        action: 'account.session.bound',
        targetJson: { botWid },
        metadataJson: { whatsAppSessionId: this.config.WHATSAPP_SESSION_ID, whatsAppAccountId: this.config.WHATSAPP_ACCOUNT_ID }
      });
    }
  }

  async connectedWid(): Promise<string | null> {
    const account = await this.db.whatsAppSession.findUnique({ where: { id: this.config.WHATSAPP_SESSION_ID } });
    return account?.wid ?? null;
  }

  async clearWhatsAppSessionBinding(actorWid?: string): Promise<string | null> {
    const existing = await this.db.whatsAppSession.findUnique({ where: { id: this.config.WHATSAPP_SESSION_ID } });
    if (!existing?.wid) {
      return null;
    }
    const previousWid = existing.wid;
    await this.db.whatsAppSession.update({
      where: { id: existing.id },
      data: { wid: null, account: { disconnect: true }, state: WhatsAppSessionState.UNLINKED }
    });
    await this.audit.record({
      action: 'account.session.unbound',
      targetJson: { previousWid },
      metadataJson: {
        whatsAppSessionId: this.config.WHATSAPP_SESSION_ID,
        whatsAppAccountId: this.config.WHATSAPP_ACCOUNT_ID,
        ...(actorWid ? { actorWid } : {})
      }
    });
    return previousWid;
  }

}
