import { createHash } from 'node:crypto';
import { archiveMessageKey } from '../chatArchive/chatArchiveMessageKey';
import { splitTemplateTransportText } from '../templates/resolvedMessage';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { transportIdempotencyKeyForPart } from '../transport/textChunking';
import type { OutboxPayload } from './outboxService';

type EchoRow = { runtimeBindingId: string; chatId: string; providerMessageId: string | null; payloadJson: unknown };
type EchoTarget = { messageId: string; chatId: string };

function providerKeys(row: EchoRow, chatId: string, payload: Extract<OutboxPayload, { kind: 'operator-message' }>): string[] {
  const keys = row.providerMessageId ? [parseSerializedWhatsAppMessageId(row.providerMessageId)?.stanzaId ?? row.providerMessageId] : [];
  const key = payload.content.kind === 'album' ? payload.requestId + '/album' : `console:${row.runtimeBindingId}:${payload.requestId}`;
  const parts = payload.content.kind === 'text' ? splitTemplateTransportText(payload.content.text).length : 1;
  for (let index = 0; index < parts; index++) {
    const partKey = parts > 1 ? transportIdempotencyKeyForPart(key, `chunk:${index}`)! : key;
    for (const address of new Set([row.chatId, chatId])) {
      const canonical = address.replace(/@c\.us$/u, '@s.whatsapp.net');
      keys.push(`3EB0${createHash('sha256').update(`${canonical}\0${partKey}`).digest('hex').slice(0, 18).toUpperCase()}`);
    }
  }
  return keys;
}

export function operatorEchoRequests(rows: readonly EchoRow[], chatId: string): Map<string, string> {
  const requests = new Map<string, string>();
  for (const row of rows) {
    const payload = row.payloadJson as OutboxPayload | null;
    if (payload?.kind !== 'operator-message') continue;
    for (const key of providerKeys(row, chatId, payload)) {
      if (!requests.has(key)) requests.set(key, payload.requestId);
    }
  }
  return requests;
}

export function operatorAlbumEchoRequests(rows: readonly EchoRow[], chatId: string,
  scope: { runtimeBindingId: string; chatIds: ReadonlySet<string> }): Map<string, string> {
  if (!scope.chatIds.has(chatId)) return new Map();
  return operatorEchoRequests(rows.filter(row => {
    const payload = row.payloadJson as OutboxPayload | null;
    return row.runtimeBindingId === scope.runtimeBindingId && scope.chatIds.has(row.chatId) &&
      payload?.kind === 'operator-message' && payload.content.kind === 'album';
  }), chatId);
}

export function operatorEchoRequestId(input: EchoTarget, row: EchoRow): string | undefined {
  return operatorEchoRequests([row], input.chatId).get(archiveMessageKey(input.chatId, input.messageId));
}

/** Matches provider IDs, including echoes arriving before the send acknowledgement. */
export function matchesOperatorMessageEcho(input: EchoTarget, rows: EchoRow[]) {
  return rows.some(row => operatorEchoRequestId(input, row) !== undefined);
}
