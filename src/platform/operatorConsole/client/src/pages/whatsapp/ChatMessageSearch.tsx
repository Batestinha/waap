import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Heading, Input } from '#ui';
import { ChevronDown, ChevronUp, Search } from '#ui/icons';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import { formLabel as t } from './InlineFormEditor';

export interface MessageSearchHit {
  id: string;
  runtimeBindingId: string;
  chatId: string;
  title: string;
  timestamp: string;
  sender: string;
  snippet: { before: string; match: string; after: string };
}

interface SearchPage {
  items: MessageSearchHit[];
  nextCursor: string | null;
  total: number | null;
  recent: boolean;
}

interface SearchScope {
  managementUnit?: string | undefined;
  crewId: string;
  chatId?: string | undefined;
  viewerBindingId?: string | undefined;
  onAuthLost: () => void;
}

function useMessageSearch({ managementUnit, crewId, chatId, viewerBindingId, onAuthLost }: SearchScope, rawQuery: string) {
  const query = rawQuery.trim();
  const key = JSON.stringify([managementUnit, crewId, chatId, viewerBindingId, query]);
  const enabled = Boolean(crewId && Array.from(query).length >= 2 && query.length <= 200);
  const [result, setResult] = useState<{ key: string; page: SearchPage }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const [attempt, retry] = useState(0);
  const [moreBusy, setMoreBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const page = result?.key === key ? result.page : undefined;
  const error = failure?.key === key ? failure.message : undefined;

  async function read(signal: AbortSignal, cursor?: string) {
    try {
      const next = await api<SearchPage>(withQueryParams('/api/v1/whatsapp/message-search',
        { managementUnit, crewId, chatId, viewerBindingId, query, cursor }), { signal });
      if (signal.aborted) return;
      setFailure(undefined);
      setResult(current => ({ key, page: cursor && current?.key === key
        ? { ...next, items: [...current.page.items, ...next.items], total: next.items.length ? next.total : current.page.total }
        : next }));
      return next;
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) onAuthLost();
      else setFailure({ key, message: errorMessage(cause) });
    }
  }

  useEffect(() => {
    setMoreBusy(false);
    setResult(undefined);
    setFailure(undefined);
    if (!enabled) return;
    const search = new AbortController();
    controller.current = search;
    const timer = window.setTimeout(() => { void read(search.signal); }, 250);
    return () => { window.clearTimeout(timer); search.abort(); };
  }, [key, enabled, attempt, onAuthLost]);

  const more = async () => {
    const active = controller.current;
    if (!page?.nextCursor || !active || active.signal.aborted || moreBusy) return;
    setMoreBusy(true);
    try {
      return (await read(active.signal, page.nextCursor))?.items[0];
    } finally {
      if (!active.signal.aborted) setMoreBusy(false);
    }
  };
  return { enabled, page, error, more, moreBusy, retry: () => retry(value => value + 1), key };
}

function SearchFeedback(props: { search: ReturnType<typeof useMessageSearch> }) {
  const { page, error, enabled, retry } = props.search;
  return <>
    {error ? <Alert tone="error" title={error} action={<Button onClick={retry}>{t('Retry', 'Tentar novamente')}</Button>} /> : null}
    {enabled && !page && !error ? <span role="status">{t('Searching messages…', 'A pesquisar mensagens…')}</span> : null}
    {page?.recent ? <p>{t('Searching recently archived messages. Enter three letters or digits in a row to search all history.',
      'A pesquisar mensagens arquivadas recentemente. Escreve três letras ou algarismos seguidos para pesquisares em todo o histórico.')}</p> : null}
    {page && !page.items.length ? <span role="status">{t('No matching messages', 'Nenhuma mensagem encontrada')}</span> : null}
  </>;
}

export function CrewMessageResults(props: SearchScope & { query: string; open: (hit: MessageSearchHit) => void }) {
  const search = useMessageSearch(props, props.query);
  if (!search.enabled) return null;
  const title = t('Messages', 'Mensagens');
  return <section className="chat-search-results" aria-label={title} data-ui="crew-message-results">
    <Heading level={4}>{title}</Heading>
    <SearchFeedback search={search} />
    {search.page?.items.length ? <ul>
      {search.page.items.map(hit => <li key={hit.id}>
        <Button variant="text" fullWidth className="chat-search-hit" onClick={() => props.open(hit)}>
          <span className="chat-search-hit-text">
            <strong>{hit.title}</strong>
            <small>{hit.sender} · <time dateTime={hit.timestamp}>{new Date(hit.timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time></small>
            <span>{hit.snippet.before}<mark>{hit.snippet.match}</mark>{hit.snippet.after}</span>
          </span>
        </Button>
      </li>)}
    </ul> : null}
    {search.page?.nextCursor ? <Button busy={search.moreBusy} onClick={() => void search.more()}>{t('Load more messages', 'Carregar mais mensagens')}</Button> : null}
  </section>;
}

export function SearchThisChat(props: SearchScope & { jump: (hit: MessageSearchHit) => void; preview: boolean; close: () => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<{ key: string; id: string }>();
  const input = useRef<HTMLInputElement>(null);
  const search = useMessageSearch(props, query);
  const items = search.page?.items ?? [];
  const index = active?.key === search.key ? items.findIndex(hit => hit.id === active.id) : -1;
  const first = items[0];

  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (first) {
      setActive({ key: search.key, id: first.id });
      if (props.preview) props.jump(first);
    }
  }, [search.key, first?.id]);

  function select(hit: MessageSearchHit | undefined) {
    if (!hit) return;
    setActive({ key: search.key, id: hit.id });
    props.jump(hit);
  }

  const label = t('Search this chat', 'Pesquisar nesta conversa');
  return <section className="search-this-chat" aria-label={label} data-ui="search-this-chat"
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); props.close(); }
    }}>
    <div className="chat-search-controls">
      <Input ref={input} prefix={<Search size={16} />} aria-label={label} placeholder={label} value={query} maxLength={200}
        onChange={event => setQuery(event.target.value)} />
      <Button variant="text" icon={<ChevronUp size={17} />} aria-label={t('Previous hit', 'Resultado anterior')}
        disabled={index <= 0} onClick={() => select(items[index - 1])} />
      <Button variant="text" icon={<ChevronDown size={17} />} aria-label={t('Next hit', 'Resultado seguinte')}
        disabled={index < 0 || (index + 1 >= items.length && !search.page?.nextCursor)} busy={search.moreBusy}
        onClick={() => { if (items[index + 1]) select(items[index + 1]); else void search.more().then(select); }} />
    </div>
    {index >= 0 ? <span role="status">{index + 1} / {search.page?.total ?? items.length}</span> : null}
    <SearchFeedback search={search} />
    <div className="chat-search-results">
      {items.map((hit, position) => <Button key={hit.id} variant="text" fullWidth className="chat-search-hit"
        aria-current={position === index} onClick={() => select(hit)}>
        <span className="chat-search-hit-text"><strong>{hit.sender}</strong>
          <small>{new Date(hit.timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</small>
          <span>{hit.snippet.before}<mark>{hit.snippet.match}</mark>{hit.snippet.after}</span>
        </span>
      </Button>)}
      {search.page?.nextCursor && <Button busy={search.moreBusy} onClick={() => void search.more()}>{t('Load more messages', 'Carregar mais mensagens')}</Button>}
    </div>
  </section>;
}
