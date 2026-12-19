import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, BodyText, Button, Input, Space } from '#ui';
import { X } from '#ui/icons';
import { Square, Star } from '../../components/ActionSymbols';
import { ConversationAvatar } from './conversationDirectory';
import type { InboxChat, InboxItem } from '../../../../crewInboxContract';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { formLabel as t } from './InlineFormEditor';
import { createMessageQueue, forwardChoice, FORWARD_CHAT_LIMIT, isForwardDestination, type MessageJob, type MessageJobResult } from './messageSelection';
import { useCrewInbox } from './useCrewInbox';

export const starredTitle = () => t('Starred messages', 'Mensagens com estrela');

export function ForwardChoices({ crewId, binding, onAuthLost, onSend }: {
  crewId: string; binding: string; onAuthLost(): void; onSend(chats: readonly InboxChat[]): void;
}) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<readonly InboxChat[]>([]);
  const sent = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const inbox = useCrewInbox(JSON.stringify({ crewId, when: 'current', filter: 'all', sort: 'recent', query: search }), 0, onAuthLost);
  const candidates = useMemo(() => (inbox.data?.items ?? []).flatMap((item: InboxItem) => item.type === 'chat' ? [item.chat] : item.community.children)
    .filter(chat => isForwardDestination(chat, binding))
    .sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || a.title.localeCompare(b.title)), [inbox.data, binding]);
  return <div className="message-action-dialog" data-ui="forward-choices">
    <Input aria-label={t('Search chats', 'Pesquisar conversas')} placeholder={t('Search chats', 'Pesquisar conversas')}
      value={query} onChange={event => setQuery(event.target.value)} />
    <Space wrap>
      {chosen.map(chat => <Button key={chat.id} size="small" icon={<X size={14} />}
        aria-label={t(`Remove ${chat.title}`, `Remover ${chat.title}`)}
        onClick={() => setChosen(rows => rows.filter(row => row.id !== chat.id))}>{chat.title}</Button>)}
    </Space>
    <BodyText role="status" type="secondary">{chosen.length} / {FORWARD_CHAT_LIMIT} {t('chats', 'conversas')}</BodyText>
    <div className="message-action-list">
      {candidates.map(chat => {
        const picked = chosen.some(row => row.id === chat.id);
        return <Button key={chat.id} variant="text" fullWidth className="message-action-list-row" aria-pressed={picked}
          disabled={!picked && chosen.length >= FORWARD_CHAT_LIMIT}
          onClick={() => setChosen(rows => picked ? rows.filter(row => row.id !== chat.id) : forwardChoice(rows, chat))}>
          <ConversationAvatar label={chat.title} src={chat.avatarDataUrl} kind={chat.kind} size={30} />
          <span>{chat.title}</span>
        </Button>;
      })}
      {!inbox.loading && !inbox.error && !candidates.length && <BodyText type="secondary">{t('No matching chats on this page.', 'Nenhuma conversa correspondente nesta página.')}</BodyText>}
      {inbox.error && <Alert tone="error" title={inbox.error} action={<Button onClick={inbox.reload}>{t('Retry', 'Tentar novamente')}</Button>} />}
      {inbox.data?.nextCursor && <Button busy={inbox.moreBusy} onClick={inbox.more}>{t('Load more', 'Carregar mais')}</Button>}
      {inbox.loading && !inbox.moreBusy && <BodyText role="status">{t('Loading chats…', 'A carregar conversas…')}</BodyText>}
    </div>
    <Button variant="primary" disabled={!chosen.length} onClick={() => {
      if (sent.current || !chosen.length) return;
      sent.current = true;
      onSend(chosen);
    }}>{t('Send', 'Enviar')}</Button>
  </div>;
}

export function MessageWork({ jobs, close, registerStop, settled }: {
  jobs: readonly MessageJob[]; close(): void; registerStop(stop: () => void): void;
  settled(results: readonly MessageJobResult[]): void;
}) {
  const [results, setResults] = useState<readonly MessageJobResult[]>([]);
  const [running, setRunning] = useState(true);
  const [stopping, setStopping] = useState(false);
  const queue = useMemo(() => createMessageQueue(jobs, (next, active) => {
    setResults(next);
    setRunning(active);
    if (!active) settled(next);
  }), [jobs, settled]);
  useEffect(() => {
    registerStop(() => { queue.stop(); setStopping(true); });
    void queue.run();
  }, [queue, registerStop]);
  const succeeded = results.filter(result => result.status === 'succeeded');
  const failed = results.filter(result => result.status === 'failed');
  const stopped = results.filter(result => result.status === 'stopped');
  return <div className="message-action-dialog" data-ui="message-work">
    {running ? <>
      <BodyText role="status">{t(`${succeeded.length + failed.length} of ${jobs.length}`, `${succeeded.length + failed.length} de ${jobs.length}`)}</BodyText>
      <Button icon={<Square size={15} />} disabled={stopping} onClick={() => { queue.stop(); setStopping(true); }}>
        {stopping ? t('Stopping…', 'A parar…') : t('Stop', 'Parar')}
      </Button>
    </> : <>
      <BodyText role="status">{[
        succeeded.length && t(`${succeeded.length} succeeded`, `${succeeded.length} concluídas`),
        failed.length && t(`${failed.length} failed`, `${failed.length} falharam`),
        stopped.length && t(`${stopped.length} stopped`, `${stopped.length} interrompidas`)
      ].filter(Boolean).join(', ')}.</BodyText>
      <div className="message-action-list">
        {succeeded.length > 0 && <details><summary>{t('Succeeded', 'Concluídas')}</summary><ul>
          {succeeded.map(({ job }) => <li key={job.requestId}>{job.label}</li>)}
        </ul></details>}
        {failed.length > 0 && <ul aria-label={t('Failed actions', 'Ações que falharam')}>
          {failed.map(({ job, reason }) => <li key={job.requestId}><strong>{job.label}</strong><div>{reason}</div></li>)}
        </ul>}
        {stopped.length > 0 && <details><summary>{t('Stopped', 'Interrompidas')}</summary><ul>
          {stopped.map(({ job }) => <li key={job.requestId}>{job.label}</li>)}
        </ul></details>}
      </div>
      <Space wrap>
        {failed.length > 0 && <Button onClick={() => { setStopping(false); void queue.run(true); }}>{t('Retry failed', 'Repetir as que falharam')}</Button>}
        <Button onClick={close}>{t('Close', 'Fechar')}</Button>
      </Space>
    </>}
  </div>;
}

export interface StarredItem { id: string; chatId: string; chatTitle: string; senderName: string; time: string; text: string }
interface StarPage { items: StarredItem[]; nextCursor: string | null }

export function StarredMessages({ bindings, chatId, archiveBinding, openMessage, unstar }: {
  bindings: readonly { bindingId: string; name: string }[];
  chatId?: string;
  /** The bot whose copy of a group the transcript shows. */
  archiveBinding?: string;
  openMessage(row: StarredItem, binding: string): Promise<void>;
  unstar(row: StarredItem, binding: string): Promise<void>;
}) {
  const [pages, setPages] = useState<Record<string, StarPage>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [working, setWorking] = useState('');
  const active = useRef(true);
  const pending = useRef(new Set<string>());
  const read = async (before: typeof pages, signal: AbortSignal) => {
    setBusy(true);
    setError('');
    await Promise.all(bindings.filter(bot => before[bot.bindingId]?.nextCursor !== null).map(async ({ bindingId }) => {
      const cursor = before[bindingId]?.nextCursor;
      try {
        const next = await api<StarPage>(withQueryParams('/api/v1/chat/archive/starred', {
          ...(archiveBinding && chatId?.endsWith('@g.us')
            ? { runtimeBindingId: archiveBinding, viewerBindingId: bindingId } : { runtimeBindingId: bindingId, perspective: 'account' }),
          chatId, cursor
        }), { signal });
        if (!signal.aborted) setPages(current => ({ ...current, [bindingId]: {
          items: [...(current[bindingId]?.items ?? []), ...next.items], nextCursor: next.nextCursor
        } }));
      } catch (cause) {
        if (!signal.aborted) setError(errorMessage(cause));
      }
    }));
    if (!signal.aborted) setBusy(false);
  };
  const fetchPages = useRef<AbortController | null>(null);
  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    fetchPages.current = controller;
    void read({}, controller.signal);
    return () => { active.current = false; fetchPages.current?.abort(); };
  }, []);
  const rows = bindings.flatMap(bot => (pages[bot.bindingId]?.items ?? []).map(row => ({ row, bot })))
    .sort((a, b) => Date.parse(b.row.time) - Date.parse(a.row.time));
  const day = new Intl.DateTimeFormat(navigator.language, { dateStyle: 'full' });
  return <div className="message-action-dialog" data-ui="starred-messages">
    {error && <Alert tone="error" title={error} />}
    {!busy && !rows.length && !error && <BodyText>{t('No starred messages.', 'Não há mensagens com estrela.')}</BodyText>}
    <div className="message-action-list">
      {rows.map(({ row, bot }, index) => {
        const key = bot.bindingId + ':' + row.id;
        const previous = rows[index - 1];
        const heading = day.format(new Date(row.time));
        const first = !previous || day.format(new Date(previous.row.time)) !== heading;
        return <div key={key}>
          {first && <h3>{heading}</h3>}
          <div className="starred-message-row">
            <Button fullWidth variant="text" className="message-action-list-row" disabled={Boolean(working)}
              onClick={() => void openMessage(row, bot.bindingId).catch(cause => { if (active.current) setError(errorMessage(cause)); })}>
              <span><strong>{row.senderName}</strong>{!chatId && <small>{row.chatTitle}{bindings.length > 1 ? ` · ${bot.name}` : ''}</small>}
                <small className="message-action-preview">{row.text}</small>
              </span>
            </Button>
            <Button variant="text" icon={<Star size={16} />} busy={working === key}
              aria-label={t(`Unstar ${row.text}`, `Remover estrela de ${row.text}`)} disabled={busy || Boolean(working)} onClick={() => {
                if (pending.current.has(key)) return;
                pending.current.add(key);
                setWorking(key);
                setError('');
                void unstar(row, bot.bindingId).then(() => {
                  if (!active.current) return;
                  setPages(current => ({ ...current, [bot.bindingId]: {
                    ...current[bot.bindingId]!, items: current[bot.bindingId]!.items.filter(item => item.id !== row.id)
                  } }));
                }).catch(cause => { if (active.current) setError(errorMessage(cause)); }).finally(() => {
                  pending.current.delete(key);
                  if (active.current) setWorking('');
                });
              }} />
          </div>
        </div>;
      })}
    </div>
    {busy && <BodyText role="status">{t('Loading…', 'A carregar…')}</BodyText>}
    {!busy && (error || bindings.some(bot => pages[bot.bindingId]?.nextCursor)) && <Button disabled={Boolean(working)} onClick={() => {
      fetchPages.current?.abort();
      const controller = new AbortController();
      fetchPages.current = controller;
      void read(pages, controller.signal);
    }}>{error ? t('Retry', 'Tentar novamente') : t('Load more', 'Carregar mais')}</Button>}
  </div>;
}
