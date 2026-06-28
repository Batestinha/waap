import type { ChatArchivePolicy, ChatArchiveSearchResult, ChatArchiveService } from './chatArchiveService';
import { ChatArchiveAccessService } from './chatArchiveAccessService';

export type ChatArchiveExportFormat = 'html' | 'txt' | 'json';

export interface ChatArchiveExportInput {
  actorWid: string;
  chatId: string;
  policy?: ChatArchivePolicy | undefined;
  format?: ChatArchiveExportFormat | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  skipAuthorization?: boolean | undefined;
}

export interface ChatArchiveExportDocument {
  filename: string;
  mimeType: string;
  buffer: Buffer;
  messageCount: number;
  chatTitle: string;
  format: ChatArchiveExportFormat;
}

export class ChatArchiveExportService {
  constructor(
    private readonly archive: ChatArchiveService,
    private readonly access: ChatArchiveAccessService
  ) {}

  async exportChat(input: ChatArchiveExportInput): Promise<ChatArchiveExportDocument> {
    if (!input.skipAuthorization) {
      const allowed = await this.access.canReadChat(input.actorWid, input.chatId, input.policy);
      if (!allowed) {
        throw new Error('You do not have access to that archived chat.');
      }
    }

    const format = input.format ?? 'html';
    const [chat] = await this.archive.listChats({ chatIds: [input.chatId], includeExpired: false });
    const messages = await this.archive.listMessages({
      chatId: input.chatId,
      ...(input.since ? { since: input.since } : {}),
      ...(input.until ? { until: input.until } : {}),
      includeExpired: false,
      order: 'asc'
    });
    const chatTitle = chat?.chatDisplayName || chat?.groupDisplayName || input.chatId;
    const generatedAt = new Date();
    const rendered = renderExport({
      format,
      chatTitle,
      chatId: input.chatId,
      communityTitle: chat?.communityDisplayName ?? undefined,
      actorWid: input.actorWid,
      generatedAt,
      since: input.since,
      until: input.until,
      messages
    });
    return {
      filename: `${safeFilename(chatTitle)}-archive.${format}`,
      mimeType: mimeTypeForFormat(format),
      buffer: Buffer.from(rendered, 'utf8'),
      messageCount: messages.length,
      chatTitle,
      format
    };
  }
}

function renderExport(input: {
  format: ChatArchiveExportFormat;
  chatTitle: string;
  chatId: string;
  communityTitle?: string | undefined;
  actorWid: string;
  generatedAt: Date;
  since?: Date | undefined;
  until?: Date | undefined;
  messages: ChatArchiveSearchResult[];
}): string {
  if (input.format === 'json') {
    return JSON.stringify({
      chatTitle: input.chatTitle,
      chatId: input.chatId,
      communityTitle: input.communityTitle ?? null,
      exportedBy: input.actorWid,
      generatedAt: input.generatedAt.toISOString(),
      since: input.since?.toISOString() ?? null,
      until: input.until?.toISOString() ?? null,
      messageCount: input.messages.length,
      messages: input.messages
    }, null, 2);
  }
  if (input.format === 'txt') {
    return renderTextExport(input);
  }
  return renderHtmlExport(input);
}

function renderTextExport(input: Parameters<typeof renderExport>[0]): string {
  const header = [
    input.chatTitle,
    `Chat ID: ${input.chatId}`,
    ...(input.communityTitle ? [`Community: ${input.communityTitle}`] : []),
    `Exported by: ${input.actorWid}`,
    `Generated at: ${input.generatedAt.toISOString()}`,
    ...(input.since ? [`Since: ${input.since.toISOString()}`] : []),
    ...(input.until ? [`Until: ${input.until.toISOString()}`] : []),
    `Messages: ${input.messages.length}`
  ];
  const body = input.messages.map((message) => {
    const author = authorLabel(message);
    return `[${message.timestamp.toISOString()}] ${author}: ${message.bodyText}`;
  });
  return `${header.join('\n')}\n\n${body.join('\n')}`;
}

function renderHtmlExport(input: Parameters<typeof renderExport>[0]): string {
  const days = groupMessagesByDay(input.messages);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.chatTitle)} archive</title>
  <style>
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; color: #17202a; background: #f6f7f9; }
    main { max-width: 920px; margin: 0 auto; padding: 24px; }
    header { margin-bottom: 20px; }
    h1 { font-size: 28px; margin: 0 0 8px; }
    .meta { color: #5f6b7a; font-size: 14px; line-height: 1.5; }
    .day { margin: 24px 0 12px; color: #465466; font-weight: 700; }
    .message { background: #fff; border: 1px solid #dfe4ea; border-radius: 8px; padding: 12px 14px; margin: 8px 0; }
    .message-head { display: flex; gap: 12px; align-items: baseline; color: #536170; font-size: 13px; margin-bottom: 6px; }
    .author { color: #1e4f7a; font-weight: 700; }
    .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
    a { color: #0b62a3; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(input.chatTitle)}</h1>
      <div class="meta">
        <div>Chat ID: ${escapeHtml(input.chatId)}</div>
        ${input.communityTitle ? `<div>Community: ${escapeHtml(input.communityTitle)}</div>` : ''}
        <div>Exported by: ${escapeHtml(input.actorWid)}</div>
        <div>Generated at: ${escapeHtml(input.generatedAt.toISOString())}</div>
        ${input.since ? `<div>Since: ${escapeHtml(input.since.toISOString())}</div>` : ''}
        ${input.until ? `<div>Until: ${escapeHtml(input.until.toISOString())}</div>` : ''}
        <div>Messages: ${input.messages.length}</div>
      </div>
    </header>
    ${days.map(([day, messages]) => `
      <section>
        <div class="day">${escapeHtml(day)}</div>
        ${messages.map(renderHtmlMessage).join('\n')}
      </section>
    `).join('\n')}
  </main>
</body>
</html>`;
}

function renderHtmlMessage(message: ChatArchiveSearchResult): string {
  const author = authorLabel(message);
  const body = linkify(escapeHtml(message.bodyText));
  return `<article class="message">
    <div class="message-head"><span class="author">${escapeHtml(author)}</span><time>${escapeHtml(message.timestamp.toISOString())}</time></div>
    <div class="body">${body}${message.hasMedia ? '<div class="meta">Media metadata archived; binary media is not embedded.</div>' : ''}</div>
  </article>`;
}

function authorLabel(message: ChatArchiveSearchResult): string {
  const wid = message.authorWid || (message.fromMe ? 'bot' : 'unknown');
  const displayName = cleanDisplayName(message.authorDisplayName);
  return displayName && displayName !== wid ? `${displayName} (${wid})` : wid;
}

function groupMessagesByDay(messages: ChatArchiveSearchResult[]): Array<[string, ChatArchiveSearchResult[]]> {
  const days = new Map<string, ChatArchiveSearchResult[]>();
  for (const message of messages) {
    const day = message.timestamp.toISOString().slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), message]);
  }
  return [...days.entries()];
}

function mimeTypeForFormat(format: ChatArchiveExportFormat): string {
  switch (format) {
    case 'html': return 'text/html; charset=utf-8';
    case 'txt': return 'text/plain; charset=utf-8';
    case 'json': return 'application/json; charset=utf-8';
  }
}

function safeFilename(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized || 'chat';
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/"/g, "'") : undefined;
}

function linkify(value: string): string {
  return value.replace(/\bhttps?:\/\/[^\s<]+/gi, (url) =>
    `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a>`
  );
}
