import type { CommandRouter } from '../../router/commandRouter';
import type { NormalizedMessage } from '../../wa/transportTypes';
import { isOtpCode } from './otp';
import type { OwnerManager } from './ownerManager';

export function registerOwnerCommands(router: CommandRouter, ownerManager: OwnerManager): void {
  router.register('om', 'new-subowner', async ({ message, transport }) => {
    const otp = await ownerManager.createSubownerOtp(message.senderWid);
    const ownerWid = await ownerManager.getOwnerWid();
    if (!ownerWid) {
      return { handled: true, text: 'Owner account is not bound yet.' };
    }

    await transport.sendText(
      ownerWid,
      `Subowner claim OTP: ${otp.code}\nExpires at: ${otp.expiresAt.toISOString()}\nShare it only with the intended subowner.`
    );

    return {
      handled: true,
      text: message.context === 'private' ? 'Subowner OTP generated.' : 'Subowner OTP sent to the owner account.'
    };
  });

  router.register('claim', '*', async ({ message, command, transport }) => {
    const code = command.subcommand ?? command.args[0];
    const result = await ownerManager.claimSubowner(code ?? '', message.senderWid, message.context === 'private');
    if (!result.ok) {
      return { handled: true, text: result.reason ?? 'Claim failed.' };
    }

    await transport.sendText(message.chatId, 'Subowner claim accepted.');
    if (result.ownerWid && result.ownerWid !== message.chatId) {
      await transport.sendText(result.ownerWid, `A new subowner has claimed access: ${message.senderWid}`);
    }
    return { handled: true };
  });
}

export function parseBareClaim(message: NormalizedMessage): string | null {
  const body = message.body.trim();
  return message.context === 'private' && isOtpCode(body) ? body : null;
}
