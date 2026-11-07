import { createHash } from 'node:crypto';
import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { transportIdempotencyKeyForPart } from '../transport/textChunking';
import type { OutboxPayload } from './outboxService';
/** Matches provider IDs, including echoes arriving before the send acknowledgement. */
export function matchesOperatorMessageEcho(input:{messageId:string;chatId:string},rows:Array<{runtimeBindingId:string;chatId:string;providerMessageId:string|null;payloadJson:unknown}>) {
  const matches=(id:string) => input.messageId === id || input.messageId.endsWith(`_${id}`);
  return rows.some(row => {
    if(row.providerMessageId && matches(row.providerMessageId))return true;
    const payload=row.payloadJson as OutboxPayload;
    if(payload?.kind !== 'operator-message')return false;
    const key=`console:${row.runtimeBindingId}:${payload.requestId}`;
    const parts=payload.content.kind === 'text' ? splitTemplateTransportText(payload.content.text).length : 1;
    for(let index=0;index<parts;index++) {
      const partKey=parts>1 ? transportIdempotencyKeyForPart(key,`chunk:${index}`)! : key;
      for(const address of [row.chatId,input.chatId]) {
        const chatId=address.replace(/@c\.us$/,'@s.whatsapp.net');
        const messageId=`3EB0${createHash('sha256').update(`${chatId}\0${partKey}`).digest('hex').slice(0,18).toUpperCase()}`;
        if(matches(messageId))return true;
      }
    }
    return false;
  });
}
