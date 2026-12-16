export const MAX_ARCHIVE_EXPORT_MESSAGES = 20_000;

const ARCHIVE_EXPORT_PATH_BASE = new URL('https://operator-console.invalid');

export interface ArchiveExportUrlInput {
  exportApiPath: string;
  runtimeBindingId: string;
  chatId: string;
  format: 'html' | 'pdf' | 'txt' | 'json';
  maxMessages: number;
  overflowStrategy: 'reject' | 'truncate_oldest' | 'truncate_newest';
  disposition?: 'inline' | 'attachment' | undefined;
  since?: string | undefined;
  until?: string | undefined;
}

export interface ArchiveRichHtmlUrlInput {
  exportApiPath: string;
  runtimeBindingId: string;
  chatId: string;
  since?: string | undefined;
  until?: string | undefined;
}

export function normalizeArchiveExportApiPath(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const candidate = value.trim();
  if (
    !candidate.startsWith('/')
    || candidate.startsWith('//')
    || candidate.includes('\\')
    || candidate.includes('?')
    || candidate.includes('#')
  ) {
    return null;
  }
  try {
    const parsed = new URL(candidate, ARCHIVE_EXPORT_PATH_BASE);
    return parsed.origin === ARCHIVE_EXPORT_PATH_BASE.origin ? parsed.pathname : null;
  } catch {
    return null;
  }
}

export function archiveExportUrl(input: ArchiveExportUrlInput): string {
  const exportApiPath = normalizeArchiveExportApiPath(input.exportApiPath);
  if (!exportApiPath) {
    throw new RangeError('Archive export API path must be a same-origin absolute path without a query or hash.');
  }
  const params = new URLSearchParams({
    runtimeBindingId: input.runtimeBindingId,
    chatId: input.chatId,
    format: input.format,
    maxMessages: String(input.maxMessages),
    overflowStrategy: input.overflowStrategy
  });
  if (!input.chatId.endsWith('@g.us')) params.set('perspective', 'account');
  if (input.disposition) params.set('disposition', input.disposition);
  setOptionalParam(params, 'since', input.since);
  setOptionalParam(params, 'until', input.until);
  return `${exportApiPath}?${params.toString()}`;
}

/**
 * Builds the bounded, same-origin rich archive view URL. Keep this allowlist
 * explicit so transcript-only state such as search terms and cursors cannot
 * accidentally alter or leak into the rendered HTML export.
 */
export function archiveRichHtmlUrl(input: ArchiveRichHtmlUrlInput): string {
  return archiveExportUrl({
    exportApiPath: input.exportApiPath,
    runtimeBindingId: input.runtimeBindingId,
    chatId: input.chatId,
    format: 'html',
    disposition: 'inline',
    maxMessages: MAX_ARCHIVE_EXPORT_MESSAGES,
    overflowStrategy: 'reject',
    ...(input.since ? { since: input.since } : {}),
    ...(input.until ? { until: input.until } : {})
  });
}

function setOptionalParam(params: URLSearchParams, key: string, value: string | undefined): void {
  const normalized = value?.trim();
  if (normalized) {
    params.set(key, normalized);
  }
}
