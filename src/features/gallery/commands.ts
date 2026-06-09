import type { AppConfig } from '../../config';
import type { CommandRouter } from '../../router/commandRouter';
import type { PermissionManager } from '../permissionManager/permissionManager';
import type { GalleryManager } from './galleryManager';

export function registerGalleryCommands(input: {
  router: CommandRouter;
  gallery: GalleryManager;
  permissions: PermissionManager;
  config: AppConfig;
}): void {
  const admin = {
    plane: 'bot_admin' as const,
    interaction: 'private_same_chat' as const,
    requiredAccessPlane: 'bot_admin' as const,
    featureId: 'gallery.piwigo',
    auditAction: 'gallery.admin'
  };
  const groupMember = {
    plane: 'group_operation' as const,
    interaction: 'group_same_chat' as const,
    requiredAccessPlane: 'group_member' as const,
    featureId: 'gallery.piwigo'
  };
  const groupAdmin = {
    ...groupMember,
    requiredAccessPlane: 'group_admin' as const
  };

  input.router.register('gallery', 'link', {
    ...admin,
    permission: 'gallery.link_account',
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 10,
      usage: '/gallery link piwigo_username api_key_or_password',
      description: 'Link a Piwigo account for uploads.'
    }
  }, async ({ message, command, scopeId }) => {
    const username = command.args[0];
    const secret = command.args[1];
    if (!username || !secret) {
      return { handled: true, text: 'Usage: /gallery link piwigo_username api_key_or_password' };
    }
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    await input.gallery.linkAccount({
      actorWid: message.senderWid,
      scopeId: effectiveScopeId,
      piwigoUsername: username,
      secret
    });
    return { handled: true, text: 'Piwigo account linked. Secret was stored encrypted and will not be echoed.' };
  });

  input.router.register('gallery', 'unlink', {
    ...admin,
    permission: 'gallery.link_account',
    dangerous: true,
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 20,
      usage: '/gallery unlink',
      description: 'Remove the linked Piwigo account for this scope.'
    }
  }, async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const count = await input.gallery.unlinkAccount(message.senderWid, effectiveScopeId);
    return { handled: true, text: `Revoked ${count} gallery link(s).` };
  });

  input.router.register('gallery', 'status', {
    ...admin,
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 30,
      usage: '/gallery status',
      description: 'Show Piwigo link and configuration status.'
    }
  }, async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await input.gallery.status(message.senderWid, effectiveScopeId) };
  });

  input.router.register('gallery', 'albums', {
    ...groupMember,
    permission: 'gallery.upload',
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 40,
      usage: '/gallery albums',
      description: 'List available Piwigo albums.'
    }
  }, async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const albums = await input.gallery.albums(effectiveScopeId);
    return { handled: true, text: albums.length > 0 ? albums.join('\n') : 'No Piwigo albums returned.' };
  });

  input.router.register('gallery', 'upload', {
    ...groupMember,
    permission: 'gallery.upload',
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 50,
      usage: '/gallery upload [albumId]',
      description: 'Stage an attached WhatsApp document for gallery upload.'
    }
  }, async ({ message, command, transport, scopeId }) => {
    if (!message.hasMedia) {
      return {
        handled: true,
        text: 'Send the original file as a WhatsApp document, not as a photo/video message, to preserve the bytes received by the bot.'
      };
    }
    const uploadId = await input.gallery.stageUpload({
      actorWid: message.senderWid,
      scopeId,
      groupChatId: message.context === 'group' ? message.chatId : undefined,
      messageId: message.id,
      albumId: command.args[0],
      transport
    });
    return { handled: true, text: `Upload staged: ${uploadId}. Album menu and metadata prompts are TODOs in this MVP skeleton.` };
  });

  input.router.register('gallery', 'approve', {
    ...groupAdmin,
    permission: 'gallery.approve',
    dangerous: true,
    help: {
      family: 'Gallery',
      familyOrder: 100,
      order: 60,
      usage: '/gallery approve uploadId',
      description: 'Approve a staged upload for processing.'
    }
  }, async ({ command }) => {
    const uploadId = command.args[0];
    if (!uploadId) {
      return { handled: true, text: 'Usage: /gallery approve uploadId' };
    }
    await input.gallery.approveUpload(uploadId);
    return { handled: true, text: `Upload approved for background processing: ${uploadId}` };
  });
}
