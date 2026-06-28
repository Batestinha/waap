import type { ChatArchiveMediaSummary, ChatArchivePolicy, ChatArchiveSearchResult, ChatArchiveService } from './chatArchiveService';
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
  mediaBaseUrl?: string | undefined;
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
      messages,
      mediaBaseUrl: input.mediaBaseUrl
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
  mediaBaseUrl?: string | undefined;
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
    const media = mediaForMessage(message).map((entry) => `  Media: ${mediaSummaryText(entry)}`).join('\n');
    return `[${message.timestamp.toISOString()}] ${author}: ${message.bodyText}${media ? `\n${media}` : ''}`;
  });
  return `${header.join('\n')}\n\n${body.join('\n')}`;
}

function renderHtmlExport(input: Parameters<typeof renderExport>[0]): string {
  const days = groupMessagesByDay(input.messages);
  const media = collectMediaItems(input.messages);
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
    .tabs { display: flex; gap: 8px; margin: 20px 0; }
    .tabs label { border: 1px solid #c8d0da; border-radius: 6px; padding: 6px 10px; background: #fff; color: #334155; cursor: pointer; }
    .tab-input { position: absolute; opacity: 0; pointer-events: none; }
    .tab-panel { display: none; }
    #archive-tab-messages:checked ~ .tabs label[for="archive-tab-messages"],
    #archive-tab-media:checked ~ .tabs label[for="archive-tab-media"] { background: #17202a; color: #fff; border-color: #17202a; }
    #archive-tab-messages:checked ~ #messages-panel,
    #archive-tab-media:checked ~ #media-panel { display: block; }
    .media-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
    .media-item { background: #fff; border: 1px solid #dfe4ea; border-radius: 8px; padding: 12px 14px; }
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
    <input class="tab-input" id="archive-tab-messages" name="archive-tab" type="radio" checked>
    <input class="tab-input" id="archive-tab-media" name="archive-tab" type="radio">
    <nav class="tabs"><label for="archive-tab-messages">Messages</label><label for="archive-tab-media">Media (${media.length})</label></nav>
    <section id="messages-panel" class="tab-panel">
    ${days.map(([day, messages]) => `
      <section>
        <div class="day">${escapeHtml(day)}</div>
        ${messages.map((message) => renderHtmlMessage(message, input.mediaBaseUrl)).join('\n')}
      </section>
    `).join('\n')}
    </section>
    <section id="media-panel" class="tab-panel">
      <div class="media-list">${media.map((entry) => renderHtmlMediaItem(entry, input.mediaBaseUrl)).join('\n')}</div>
    </section>
  </main>
</body>
</html>`;
}

function renderHtmlMessage(message: ChatArchiveSearchResult, mediaBaseUrl?: string | undefined): string {
  const author = authorLabel(message);
  const body = renderHtmlMessageBody(message, mediaBaseUrl);
  return `<article class="message">
    <div class="message-head"><span class="author">${escapeHtml(author)}</span><time>${escapeHtml(message.timestamp.toISOString())}</time></div>
    <div class="body">${body}</div>
  </article>`;
}

function renderHtmlMessageBody(message: ChatArchiveSearchResult, mediaBaseUrl?: string | undefined): string {
  const blocks = [linkify(escapeHtml(message.bodyText))];
  const location = payloadObject(message.payload)?.location;
  const lat = numberValue(payloadObject(location)?.latitude);
  const lng = numberValue(payloadObject(location)?.longitude);
  if (lat !== undefined && lng !== undefined) {
    blocks.push(`<div class="meta"><a href="https://maps.google.com/?q=${encodeURIComponent(`${lat},${lng}`)}">Open location</a></div>`);
  }
  for (const media of mediaForMessage(message)) {
    blocks.push(renderHtmlMedia(media, mediaDownloadHref(media, mediaBaseUrl)));
  }
  return blocks.join('\n');
}

function renderHtmlMedia(media: ChatArchiveMediaSummary, href: string | undefined): string {
  const details = mediaSummaryText(media);
  const link = href ? `<a href="${escapeHtml(href)}">Download ${escapeHtml(media.filename || 'media')}</a>` : '';
  return `<div class="meta">${escapeHtml(details)}${link ? `<div>${link}</div>` : ''}</div>`;
}

function renderHtmlMediaItem(entry: ChatArchiveMediaItem, mediaBaseUrl?: string | undefined): string {
  const author = authorLabel(entry.message);
  const href = mediaDownloadHref(entry.media, mediaBaseUrl);
  return `<article class="media-item">
    <div class="message-head"><span class="author">${escapeHtml(author)}</span><time>${escapeHtml(entry.message.timestamp.toISOString())}</time></div>
    <div>${escapeHtml(mediaSummaryText(entry.media))}</div>
    <div class="meta">Message: ${escapeHtml(entry.message.bodyText)}</div>
    ${href ? `<div><a href="${escapeHtml(href)}">Download ${escapeHtml(entry.media.filename || 'media')}</a></div>` : '<div class="meta">Metadata only</div>'}
  </article>`;
}

interface ChatArchiveMediaItem {
  message: ChatArchiveSearchResult;
  media: ChatArchiveMediaSummary;
}

function collectMediaItems(messages: ChatArchiveSearchResult[]): ChatArchiveMediaItem[] {
  return messages.flatMap((message) => mediaForMessage(message).map((media) => ({ message, media })));
}

function mediaForMessage(message: ChatArchiveSearchResult): ChatArchiveMediaSummary[] {
  return message.media ?? [];
}

function mediaDownloadHref(media: ChatArchiveMediaSummary, mediaBaseUrl?: string | undefined): string | undefined {
  if (!media.hasBinary) {
    return undefined;
  }
  const path = `/api/v1/chat/archive/media/${encodeURIComponent(media.id)}/download`;
  if (!mediaBaseUrl) {
    return path;
  }
  return new URL(path, mediaBaseUrl).toString();
}

function mediaSummaryText(media: ChatArchiveMediaSummary): string {
  return [
    media.filename || 'media',
    media.mimeType ?? undefined,
    media.sizeBytes !== null && media.sizeBytes !== undefined ? formatBytes(media.sizeBytes) : undefined,
    media.sha256 ? `sha256:${media.sha256}` : undefined,
    media.hasBinary ? `retention:${media.retentionClass}` : 'metadata only',
    media.expiresAt ? `expires:${media.expiresAt.toISOString()}` : undefined
  ].filter(Boolean).join(', ');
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

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

function payloadObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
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
