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
  input.router.register('gallery', 'link', async ({ message, command, scopeId }) => {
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

  input.router.register('gallery', 'unlink', async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const count = await input.gallery.unlinkAccount(message.senderWid, effectiveScopeId);
    return { handled: true, text: `Revoked ${count} gallery link(s).` };
  });

  input.router.register('gallery', 'status', async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    return { handled: true, text: await input.gallery.status(message.senderWid, effectiveScopeId) };
  });

  input.router.register('gallery', 'albums', async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const albums = await input.gallery.albums(effectiveScopeId);
    return { handled: true, text: albums.length > 0 ? albums.join('\n') : 'No Piwigo albums returned.' };
  });

  input.router.register('gallery', 'upload', async ({ message, command, transport, scopeId }) => {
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

  input.router.register('gallery', 'approve', async ({ command }) => {
    const uploadId = command.args[0];
    if (!uploadId) {
      return { handled: true, text: 'Usage: /gallery approve uploadId' };
    }
    await input.gallery.approveUpload(uploadId);
    return { handled: true, text: `Upload approved for background processing: ${uploadId}` };
  });
}
