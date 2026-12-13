import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Typography } from '@m3/ui';
import { api } from '../api/client';

/** What the console reports about one plugin's (or one message catalog's) queued translations. */
export interface TextTranslationStatus {
  pending: number;
  dueAt?: string | undefined;
  attempts: number;
  lastError?: string | undefined;
  lastTranslatedAt?: string | undefined;
}

/** Fired after a text save, so a notice shows the translation that now follows. */
const TEXT_SAVED_EVENT = 'wabp:text-saved';
const POLL_MS = 5_000;

export function announceTextSaved(): void {
  window.dispatchEvent(new Event(TEXT_SAVED_EVENT));
}

function statusPath(controlId: string): string {
  return `/api/v1/operator-console/controls/${encodeURIComponent(controlId)}/text-translation`;
}

/** Translate what is waiting now instead of after the quiet period. Only retryNow ends a pause after a failure. */
export function flushTextTranslation(target: { controlId: string; runtimeBindingId: string; scopeId?: string | undefined }, retryNow = false): Promise<TextTranslationStatus> {
  return api<TextTranslationStatus>(`${statusPath(target.controlId)}/flush`, { method: 'POST', keepalive: true, bodyJson: {
    runtimeBindingId: target.runtimeBindingId, ...(target.scopeId ? { scopeId: target.scopeId } : {}), ...(retryNow ? { retryNow: true } : {})
  } });
}

export function textTranslationNoticeText(status: TextTranslationStatus): string {
  const texts = status.pending === 1 ? '1 edited text' : `${status.pending} edited texts`;
  return `Translations of ${texts} follow about 30 seconds after you stop editing. Until then, other languages show the previous translation.`;
}

/**
 * 12-09: saves no longer wait for the AI. Edited text is translated in the background once editing pauses; this says
 * what is still waiting, shows a failed translation's next try, and translates at once when the editor is left.
 */
export function TextTranslationNotice(props: { controlId: string; runtimeBindingId: string; scopeId?: string | undefined; onTranslated?: (() => void) | undefined }) {
  const { controlId, runtimeBindingId, scopeId } = props;
  const [status, setStatus] = useState<TextTranslationStatus>();
  const pending = useRef(false);
  const onTranslated = useRef(props.onTranslated);
  onTranslated.current = props.onTranslated;
  const show = (next: TextTranslationStatus) => {
    if (pending.current && !next.pending) onTranslated.current?.();
    pending.current = next.pending > 0;
    setStatus(next);
  };
  const refresh = async () => {
    const query = new URLSearchParams({ runtimeBindingId, ...(scopeId ? { scopeId } : {}) });
    try { show(await api<TextTranslationStatus>(`${statusPath(controlId)}?${query.toString()}`)); } catch { /* advisory only */ }
  };
  useEffect(() => {
    if (!runtimeBindingId) return;
    void refresh();
    const listener = () => void refresh();
    window.addEventListener(TEXT_SAVED_EVENT, listener);
    return () => {
      window.removeEventListener(TEXT_SAVED_EVENT, listener);
      // Leaving the editor: nothing more is coming, so the quiet period has no purpose.
      if (pending.current) void flushTextTranslation({ controlId, runtimeBindingId, scopeId }).catch(() => undefined);
    };
  }, [controlId, runtimeBindingId, scopeId]);
  useEffect(() => {
    if (!status?.pending) return;
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [status?.pending, controlId, runtimeBindingId, scopeId]);
  if (!status?.pending) return null;
  if (status.attempts) {
    const next = status.dueAt ? new Date(status.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    return <Alert type="warning" showIcon message="Translations are waiting"
      description={`${status.lastError ?? 'The translation failed.'} Your saved text is already in use; other languages keep the previous translation.${next ? ` Next try at ${next}.` : ''}`}
      action={<Button size="small" onClick={() => void flushTextTranslation({ controlId, runtimeBindingId, scopeId }, true).then(show).catch(() => undefined)}>Try now</Button>} />;
  }
  return <Typography.Text type="secondary" role="status">{textTranslationNoticeText(status)}</Typography.Text>;
}
