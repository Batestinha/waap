import { Prisma, type PrismaClient } from '@prisma/client';
import { parseSerializedWhatsAppMessageId, serializeWhatsAppMessageKey } from '../transport/messageIds';
import type { ResolveSendQuote, SendQuoteSnapshot } from '../transport/sendQuote';

const MAX_QUOTE_TEXT = 4096;

export function archiveSendQuoteResolver(db: Pick<PrismaClient, '$queryRaw'>, runtimeBindingId: string): ResolveSendQuote {
  return async messageId => {
    const key = parseSerializedWhatsAppMessageId(messageId);
    if (!key) return undefined;
    const chat = key.remoteChatId.replace(/@c\.us$/u, '@s.whatsapp.net');
    const group = chat.endsWith('@g.us');
    const phoneAlias = chat.replace(/@s\.whatsapp\.net$/u, '@c.us');
    const addresses = group ? Prisma.sql`SELECT ${chat}::text AS wid` : Prisma.sql`
      WITH matches AS (
        SELECT id FROM "WaIdentity" WHERE wid IN (${chat}, ${phoneAlias})
        UNION SELECT "identityId" FROM "WaIdentityAlias" WHERE wid IN (${chat}, ${phoneAlias})
      )
      SELECT unnest(ARRAY[${chat}, ${phoneAlias}]::text[]) AS wid
      UNION
      SELECT spelling.wid FROM matches
      JOIN "WaIdentity" identity ON identity.id = matches.id
      CROSS JOIN LATERAL (
        SELECT identity.wid UNION SELECT wid FROM "WaIdentityAlias" WHERE "identityId" = identity.id
      ) AS address
      CROSS JOIN LATERAL (
        VALUES (address.wid), (regexp_replace(address.wid, '@s[.]whatsapp[.]net$', '@c.us')),
          (regexp_replace(address.wid, '@c[.]us$', '@s.whatsapp.net'))
      ) AS spelling(wid)
      WHERE address.wid ~ '^[0-9]+@(c[.]us|s[.]whatsapp[.]net|lid)$'
        AND (SELECT count(*) FROM matches) = 1
        AND NOT EXISTS (
          SELECT 1 FROM "WaIdentity" other WHERE other.wid = spelling.wid AND other.id <> identity.id
          UNION ALL
          SELECT 1 FROM "WaIdentityAlias" other WHERE other.wid = spelling.wid AND other."identityId" <> identity.id
        )`;
    const prefix = `${key.fromMe}_`;
    const suffix = `_${key.stanzaId}`;
    const [row] = await db.$queryRaw<Array<Omit<SendQuoteSnapshot, 'body'> & { body: string | null; blocked: boolean | null }>>`
      WITH exact AS MATERIALIZED (
        SELECT * FROM "WaMessage"
        WHERE "runtimeBindingId" = ${runtimeBindingId} AND "waMsgId" = ${messageId}
          AND "chatId" = ${key.remoteChatId} AND "fromMe" = ${key.fromMe}
      ), candidate AS (
        SELECT * FROM exact
        UNION ALL
        (SELECT m.* FROM (${addresses}) a
        JOIN "WaMessage" m ON a.wid = m."chatId"
        WHERE m."runtimeBindingId" = ${runtimeBindingId} AND m."fromMe" = ${key.fromMe}
          AND NOT EXISTS (SELECT 1 FROM exact)
          AND (m."waMsgId" IN (${messageId}, ${key.stanzaId}, ${prefix} || a.wid || ${suffix})
            ${group ? Prisma.sql`OR starts_with(m."waMsgId", ${prefix + chat + suffix + '_'})` : Prisma.empty})
        ORDER BY (m."waMsgId" = ${messageId}) DESC, (m."chatId" = ${key.remoteChatId}) DESC, m."waMsgId"
        LIMIT 1)
      )
      SELECT c."waMsgId" AS "messageId", c."chatId", c."authorWid", c."fromMe", c."messageType", c."hasMedia",
        left(d."bodyText", ${MAX_QUOTE_TEXT}::int) AS body,
        (EXISTS (
          SELECT 1 FROM "SensitiveMessageSuppression" s
          WHERE s."runtimeBindingId" = ${runtimeBindingId} AND s."providerMessageId" IN (
            ${key.stanzaId},
            CASE WHEN r."targetWaMsgId" ~ '^(true|false)_' THEN split_part(r."targetWaMsgId", '_', 3)
                 ELSE r."targetWaMsgId" END)
        ) OR c."archiveViewOnce" IS TRUE OR d."redactedAt" IS NOT NULL OR d."expiresAt" <= now()
          OR (c."archiveViewOnce" IS NULL AND c."messageType" IN ('image', 'video', 'audio', 'ptt'))
          OR c."messageType" IN ('authentication-code', 'message_deleted', 'revoked')
          OR c."archiveDisposition" IN ('technical_hidden', 'unsupported_diagnostic')) AS blocked
      FROM (SELECT 1) request
      LEFT JOIN candidate c ON true
      LEFT JOIN "WaMessageSearchDocument" d ON d."waMessageId" = c.id
      LEFT JOIN "WaMessageReply" r ON r."waMessageId" = c.id`;
    if (row?.blocked) return { quoteUnavailable: true };
    if (!row?.messageId || row.body === null) return undefined;
    const storedKey = parseSerializedWhatsAppMessageId(row.messageId);
    if (storedKey && (storedKey.remoteChatId !== row.chatId || storedKey.stanzaId !== key.stanzaId || storedKey.fromMe !== key.fromMe)) {
      return undefined;
    }
    return { quoteSnapshot: {
      messageId: storedKey ? row.messageId : serializeWhatsAppMessageKey({ ...key, remoteChatId: row.chatId })!,
      chatId: row.chatId,
      authorWid: row.authorWid,
      fromMe: row.fromMe,
      messageType: row.messageType,
      hasMedia: row.hasMedia,
      body: row.body
    } };
  };
}
