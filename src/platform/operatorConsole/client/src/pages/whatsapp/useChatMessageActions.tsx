import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { BodyText, Button, RadioGroup, useFeedback } from '#ui';
import { Copy, Download, Trash2 } from '#ui/icons';
import { Star } from '../../components/ActionSymbols';
import { ConversationAvatar, type ArchiveReactionRequest, type ArchiveSelectionChange, type ArchiveTranscriptActions } from './conversationDirectory';
import { api, ApiError, errorMessage, withQueryParams } from '../../api/client';
import type { ArrivalSignal } from './arrivalSignal';
import { type ChatMessageMenu, messageDetail, readMessageMenu, sendMessageAction } from './chatMessageActions';
import { formLabel as t } from './InlineFormEditor';
import { ForwardChoices, MessageWork } from './MessageActionDialogs';
import { MessageReactionPopover, type ReactionPopup } from './MessageReactionPopover';
import { formatSelectionCopy, MESSAGE_JOB_LIMIT, MESSAGE_SELECTION_LIMIT, selectionActions, type MessageJob, type SelectionMessage } from './messageSelection';

interface Reactor { name: string; own: boolean; avatarDataUrl?: string }
interface ReactionGroup { emoji: string; people: Reactor[] }

interface Target {
  crewId: string;
  chatId: string;
  binding: string;
  archiveBinding: string;
}

interface SelectionContext extends SelectionMessage {
  providerId?: string | undefined;
}

const validId = /^[A-Za-z0-9_-]{1,160}$/u;

export function useChatMessageActions({ target, host, arrivals, archiveChannel, onAuthLost, activity }: {
  target: Target;
  host: RefObject<HTMLDivElement | null>;
  arrivals: ArrivalSignal;
  archiveChannel: string;
  onAuthLost(): void;
  activity(): void;
}) {
  const { dialogs, toast } = useFeedback();
  const scope = JSON.stringify(target);
  const view = useMemo(() => ({}), [scope]);
  const latest = useRef(view);
  latest.current = view;
  const { chatId, binding, archiveBinding, crewId } = target;
  const current = () => latest.current === view && Boolean(binding);
  const post = (type: string, values: Record<string, unknown> = {}) => {
    if (!current()) return;
    host.current?.querySelector('iframe')?.contentWindow?.postMessage({ channel: archiveChannel, version: 1, type, ...values }, '*');
  };
  const [pinsRevision, setPinsRevision] = useState(0);
  const refreshPins = () => setPinsRevision(value => value + 1);
  const [selectionEvent, setSelection] = useState<{ view: object; change: ArchiveSelectionChange }>();
  const selection = selectionEvent?.view === view ? selectionEvent.change : undefined;
  const [selectionRevision, reviseSelection] = useState(0);
  const [rows, setRows] = useState<Map<string, SelectionContext | null>>(new Map());
  const ids = selection?.active && selection.chatId === chatId ? selection.items.map(item => item.messageId) : [];
  const selectedIds = JSON.stringify(ids);
  const cachedRows = useRef(new Map<string, SelectionContext | null>());
  const [popup, setPopup] = useState<ReactionPopup>();
  const reactionRead = useRef<AbortController | null>(null);
  const pendingReactions = useRef(new Set<string>());
  const localReactions = useRef(new Map<string, string>());
  const work = useRef<{ stop(): void } | null>(null);
  const deleted = useRef(new Set<string>());
  const rowReads = useRef(new Map<string, AbortController>());
  const menuPoint = useRef<ArchiveReactionRequest | undefined>(undefined);
  const closeReaction = useCallback(() => {
    reactionRead.current?.abort();
    setPopup(undefined);
  }, []);

  useEffect(() => {
    setSelection(undefined);
    setRows(new Map());
    cachedRows.current.clear();
    menuPoint.current = undefined;
    deleted.current.clear();
    localReactions.current.clear();
    const bridge = (event: MessageEvent) => {
      const frame = host.current?.querySelector('iframe');
      const data = event.data;
      if (!frame || event.source !== frame.contentWindow || data?.channel !== archiveChannel || data.version !== 1) return;
      if (data.type === 'message-menu' && typeof data.messageId === 'string' && validId.test(data.messageId) &&
          Number.isFinite(data.x) && Number.isFinite(data.y)) {
        const rect = frame.getBoundingClientRect();
        menuPoint.current = { chatId, messageId: data.messageId, x: rect.left + data.x, y: rect.top + data.y };
      }
      if (data.type === 'dismiss-menu' || data.type === 'message-menu') closeReaction();
      if (data.type === 'earlier-ready' || data.type === 'live-appended' || data.type === 'earlier-applied') {
        for (const id of deleted.current) post('operator-message-deleted', { messageId: id });
      }
    };
    window.addEventListener('message', bridge);
    return () => {
      window.removeEventListener('message', bridge);
      closeReaction();
      work.current?.stop();
      for (const controller of rowReads.current.values()) controller.abort();
      rowReads.current.clear();
    };
  }, [scope, host, archiveChannel, closeReaction]);

  function readRow(messageId: string, signal?: AbortSignal) {
    return api<{ html: string }>(withQueryParams('/api/v1/chat/archive/view', {
      runtimeBindingId: archiveBinding, viewerBindingId: binding, chatId, messageId, deferredMedia: true,
      perspective: chatId.endsWith('@g.us') ? undefined : 'account', locale: t('en', 'pt-PT')
    }), signal ? { signal } : {});
  }

  function changed(action: string, messageId?: string) {
    if (!current()) return;
    activity();
    if (action !== 'star' && action !== 'unstar' && action !== 'pin-message' && action !== 'unpin-message') arrivals.notify();
    if (action !== 'forward') arrivals.notifyDelivery(messageId);
    if (action === 'pin-message' || action === 'unpin-message' || action.startsWith('delete-')) refreshPins();
    if (!messageId) return;
    if (cachedRows.current.delete(messageId)) {
      setRows(new Map(cachedRows.current));
      reviseSelection(value => value + 1);
    }
    if (action.startsWith('delete-')) {
      deleted.current.add(messageId);
      post('operator-message-deleted', { messageId });
      return;
    }
    if (!['edit', 'react', 'keep', 'unkeep', 'fill-form'].includes(action)) return;
    rowReads.current.get(messageId)?.abort();
    const controller = new AbortController();
    rowReads.current.set(messageId, controller);
    void readRow(messageId, controller.signal).then(({ html }) => {
      if (!controller.signal.aborted) post('operator-refresh-row', { action, messageId, html });
    }).catch(() => undefined).finally(() => {
      if (rowReads.current.get(messageId) === controller) rowReads.current.delete(messageId);
    });
  }

  useEffect(() => {
    if (!binding || !selection?.active) return;
    const controller = new AbortController();
    const selected = new Set(JSON.parse(selectedIds) as string[]);
    for (const id of cachedRows.current.keys()) {
      if (!selected.has(id)) cachedRows.current.delete(id);
    }
    const load = async () => {
      for (const id of selected) {
        if (controller.signal.aborted || cachedRows.current.has(id)) continue;
        try {
          const detail = await messageDetail(archiveBinding, chatId, id, controller.signal);
          let menu: ChatMessageMenu | undefined;
          try {
            menu = await readMessageMenu(binding, chatId, id, controller.signal);
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
          }
          if (controller.signal.aborted) return;
          cachedRows.current.set(id, {
            id, text: detail.bodyText, senderName: detail.authorIdentity?.displayName || menu?.message.senderName || t('Unknown participant', 'Participante desconhecido'),
            time: detail.timestamp, media: (detail.media ?? []).filter(media => media.hasBinary &&
              (!media.availability || media.availability === 'retained') && (!media.expiresAt || Date.parse(media.expiresAt) > Date.now())),
            providerId: menu?.message.providerMessageId, menu: menu?.actions
          });
        } catch {
          if (controller.signal.aborted) return;
          cachedRows.current.set(id, null);
        }
        setRows(new Map(cachedRows.current));
      }
    };
    void load();
    return () => controller.abort();
  }, [scope, selectedIds, selection?.active, selectionRevision]);

  const readStoredReactors = async (id: string, signal?: AbortSignal) => {
    const query = { runtimeBindingId: binding, perspective: 'account', chatId, messageId: id };
    try {
      return (await api<{ groups: ReactionGroup[] }>(withQueryParams('/api/v1/chat/archive/reactions', query), signal ? { signal } : {})).groups;
    } catch (error) {
      // A group frame can be rendering the employer's copy of this message.
      if (!(error instanceof ApiError) || error.status !== 404 || binding === archiveBinding || !chatId.endsWith('@g.us')) throw error;
      return (await api<{ groups: ReactionGroup[] }>(withQueryParams('/api/v1/chat/archive/reactions', {
        ...query, runtimeBindingId: archiveBinding, viewerBindingId: binding, perspective: undefined
      }), signal ? { signal } : {})).groups;
    }
  };

  const readReactors = async (id: string, signal?: AbortSignal) => {
    const groups = await readStoredReactors(id, signal);
    const local = localReactions.current.get(id);
    if (!current() || signal?.aborted || local === undefined) return groups;
    const recorded = groups.find(group => group.people.some(person => person.own));
    if ((recorded?.emoji ?? '') === local) {
      localReactions.current.delete(id);
      return groups;
    }
    const people = groups.map(group => ({ ...group, people: group.people.filter(person => !person.own) }));
    if (local) {
      const own = recorded?.people.find(person => person.own) ?? { name: t('You', 'Tu'), own: true };
      const target = people.find(group => group.emoji === local);
      if (target) target.people.push(own);
      else people.push({ emoji: local, people: [own] });
    }
    return people.filter(group => group.people.length);
  };

  function showReaction(request: ArchiveReactionRequest) {
    if (!current() || request.chatId !== chatId || pendingReactions.current.has(scope + ':' + request.messageId)) return;
    reactionRead.current?.abort();
    const controller = new AbortController();
    reactionRead.current = controller;
    setPopup({ ...request, loading: true });
    void readReactors(request.messageId, controller.signal).then(groups => {
      if (!controller.signal.aborted && current()) setPopup({ ...request, loading: false, own: groups.find(group => group.people.some(person => person.own))?.emoji });
    }).catch(error => {
      if (!controller.signal.aborted && current()) { closeReaction(); toast.error(errorMessage(error)); }
    });
  }

  async function react(messageId: string, emoji: string, previous: string) {
    const key = scope + ':' + messageId;
    if (!current() || pendingReactions.current.has(key)) return;
    pendingReactions.current.add(key);
    post('operator-reaction', { messageId, emoji });
    try {
      const menu = await readMessageMenu(binding, chatId, messageId);
      if (!menu.actions.some(action => action.id === 'react')) throw new Error(t('This message cannot be reacted to.', 'Não é possível reagir a esta mensagem.'));
      await sendMessageAction(binding, chatId, menu.message.providerMessageId, 'react', { emoji }, undefined, current);
      if (current()) localReactions.current.set(messageId, emoji);
      changed('react', messageId);
    } catch (error) {
      post('operator-reaction', { messageId, emoji: previous });
      post('operator-reaction', { messageId, emoji: null });
      if (current()) toast.error(errorMessage(error));
    } finally { pendingReactions.current.delete(key); }
  }

  function fromMenu(messageId: string) {
    const point = menuPoint.current;
    const rect = host.current?.getBoundingClientRect();
    showReaction(point?.messageId === messageId ? point : {
      chatId, messageId, x: rect ? rect.left + rect.width / 2 : window.innerWidth / 2,
      y: rect ? rect.top + rect.height / 2 : window.innerHeight / 2
    });
  }

  const closeSelection = () => {
    post('set-selection', { active: false });
    setSelection(undefined);
    cachedRows.current.clear();
    setRows(new Map());
  };
  const focusFrame = () => host.current?.querySelector('iframe')?.focus({ preventScroll: true });

  function showWork(title: string, jobs: MessageJob[], done: string) {
    if (work.current || !jobs.length) return;
    const task = { stop: () => {}, running: true };
    work.current = task;
    const close = () => { work.current = null; dialog.destroy(); };
    const dialog = dialogs.show({ title, width: 440, actions: null, closable: false,
      onDismiss: () => {
        if (!task.running) { work.current = null; return; }
        task.stop();
        // Keep the result visible after Escape stops the queue.
        return Promise.reject();
      },
      content: <MessageWork jobs={jobs} close={close} registerStop={stop => { task.stop = stop; }}
        settled={results => {
          task.running = false;
          if (current()) activity();
          if (results.every(result => result.status === 'succeeded')) {
            close();
            toast.success(done);
            if (current()) closeSelection();
          }
        }} /> });
  }

  function jobsFor(items: readonly SelectionContext[], action: string, destination?: { id: string; title: string }): MessageJob[] {
    return items.flatMap(row => {
      const item = row.menu?.find(candidate => candidate.id === action);
      if (!item || !row.providerId) return [];
      return [{
        requestId: crypto.randomUUID(), label: [row.text.slice(0, 100) || row.senderName, destination?.title].filter(Boolean).join(' → '),
        run: async requestId => {
          await sendMessageAction(binding, chatId, row.providerId!, action, {
            ...(item.expectedState !== undefined ? { expectedState: item.expectedState } : {}), ...(destination ? { destinationChatId: destination.id } : {})
          }, requestId, current);
          changed(action, row.id);
        }
      }];
    });
  }

  function forward(items: readonly SelectionContext[]) {
    if (!current() || work.current) return;
    const title = t('Forward messages', 'Reencaminhar mensagens');
    const dialog = dialogs.show({ title, width: 500, actions: null, closable: true,
      content: <ForwardChoices crewId={crewId} binding={binding} onAuthLost={onAuthLost} onSend={destinations => {
        dialog.destroy();
        const ordered = [...items].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
        if (current()) showWork(title, destinations.flatMap(destination => jobsFor(ordered, 'forward', destination)), t('Forwarded.', 'Reencaminhado.'));
      }} /> });
  }

  function deleteMessages(items: readonly SelectionContext[], everyone: boolean, local: boolean) {
    if (!current() || work.current || !(everyone || local)) return;
    const title = t('Delete messages?', 'Eliminar mensagens?');
    let all = everyone;
    dialogs.confirm({ title, cancelLabel: t('Cancel', 'Cancelar'), content: <div>
      {everyone && local ? <RadioGroup aria-label={t('Who should this delete for?', 'Para quem queres eliminar?')}
        className="message-delete-choices" defaultValue="everyone" options={[
          { value: 'everyone', label: t('For everyone', 'Para todos') }, { value: 'local', label: t('For me', 'Para mim') }
        ]} onChange={event => { all = event.target.value === 'everyone'; }} /> : <BodyText>{everyone ? t('Delete for everyone', 'Eliminar para todos') : t('Delete for me', 'Eliminar para mim')}</BodyText>}
    </div>, confirm: { label: t('Delete', 'Eliminar'), destructive: true, onPress: () => {
      if (current()) showWork(t('Delete messages', 'Eliminar mensagens'), jobsFor(items, all ? 'delete-everyone' : 'delete-local'),
        t('Deleted.', 'Eliminado.'));
    } } });
  }

  const available = ids.flatMap(id => rows.get(id) ?? []);
  const ready = ids.length > 0 && available.length === ids.length;
  const states = selectionActions(available);
  const waiting = ids.some(id => !rows.has(id));
  const reason = waiting ? t('Loading message actions…', 'A carregar ações das mensagens…')
    : !ids.length ? t('Select messages first.', 'Seleciona primeiro as mensagens.') : undefined;
  const blocked = (allowed: boolean, en: string, pt: string) => ready && allowed ? undefined : reason ?? t(en, pt);
  const media = [...new Map(available.flatMap(row => row.media).map(attachment => [attachment.id, attachment])).values()];
  const downloadReason = media.length > MESSAGE_JOB_LIMIT
    ? t(`Choose at most ${MESSAGE_JOB_LIMIT} attachments.`, `Escolhe até ${MESSAGE_JOB_LIMIT} ficheiros.`)
    : blocked(states.canDownload, 'Every message must have downloadable media.', 'Cada mensagem tem de ter multimédia disponível.');
  const selectionButton = (label: string, disabled: string | undefined, icon: React.ReactNode, onClick: () => void) =>
    <Button size="small" variant="text" icon={icon} aria-disabled={Boolean(disabled)} aria-label={disabled ? `${label}: ${disabled}` : label}
      title={disabled} onClick={() => { if (!disabled && current()) onClick(); }}>{label}</Button>;

  const bar = binding && selection?.active && selection.chatId === chatId ? <div className="message-selection-bar" data-ui="message-selection" role="group"
    aria-label={t('Selected messages', 'Mensagens selecionadas')}>
    <BodyText strong role="status">{t(`${ids.length} selected`, `${ids.length} selecionadas`)}</BodyText>
    <div className="message-selection-actions">
      {selectionButton(t('Copy', 'Copiar'), blocked(states.canCopy, 'Each selected message needs text.', 'Cada mensagem selecionada tem de ter texto.'), <Copy size={15} />,
        () => void navigator.clipboard.writeText(formatSelectionCopy(available, navigator.language)).then(() => {
          toast.success(t('Messages copied.', 'Mensagens copiadas.'));
          if (current()) closeSelection();
        }).catch(error => toast.error(errorMessage(error))))}
      {selectionButton(states.starAction === 'unstar' ? t('Unstar', 'Remover estrela') : t('Star', 'Marcar com estrela'),
        blocked(states.canStar, 'Some messages cannot be starred.', 'Algumas mensagens não podem ser marcadas com estrela.'), <Star size={15} />,
        () => showWork(states.starAction === 'unstar' ? t('Unstar messages', 'Remover estrelas') : starredActionTitle(), jobsFor(available, states.starAction),
          states.starAction === 'unstar' ? t('Unstarred.', 'Estrela removida.') : t('Starred.', 'Marcado com estrela.')))}
      {selectionButton(t('Forward', 'Reencaminhar'), blocked(states.canForward, 'Some messages cannot be forwarded.', 'Algumas mensagens não podem ser reencaminhadas.'), null,
        () => forward(available))}
      {selectionButton(t('Download', 'Descarregar'), downloadReason, <Download size={15} />,
        () => showWork(t('Download media', 'Descarregar multimédia'), media.map(attachment => ({
          requestId: crypto.randomUUID(), label: attachment.filename || attachment.id,
          run: async () => {
            if (!current()) throw new Error(t('The chat changed.', 'A conversa mudou.'));
            const blob = await apiMedia(archiveBinding, chatId, attachment.id);
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = attachment.filename || attachment.id;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        })), t('Downloaded.', 'Descarregado.')))}
      {selectionButton(t('Delete', 'Eliminar'), blocked(states.canDeleteEveryone || states.canDeleteLocal,
        'Some messages cannot be deleted.', 'Algumas mensagens não podem ser eliminadas.'), <Trash2 size={15} />,
        () => deleteMessages(available, states.canDeleteEveryone, states.canDeleteLocal))}
      <Button size="small" onClick={closeSelection}>{t('Cancel', 'Cancelar')}</Button>
    </div>
    {waiting && <BodyText type="secondary" role="status">{reason}</BodyText>}
  </div> : null;

  const transcript: ArchiveTranscriptActions | undefined = binding ? {
    onReact: showReaction,
    onShowReactions: async request => {
      if (!current() || request.chatId !== chatId) return;
      const title = t(`Reactions ${request.emoji}`, `Reações ${request.emoji}`);
      try {
        const group = (await readReactors(request.messageId)).find(item => item.emoji === request.emoji);
        if (!current()) return;
        const dialog = dialogs.show({ title, width: 340, closable: true, actions: null,
          content: <div className="message-action-list" data-ui="message-reactors">
            {group?.people.length ? group.people.map((person, index) => {
              const avatar = <ConversationAvatar label={person.name} src={person.avatarDataUrl} kind="personal" size={30} />;
              return person.own
                ? <Button key={index} variant="text" fullWidth className="message-action-list-row" aria-label={t(`Remove your reaction ${group.emoji}`, `Remover a tua reação ${group.emoji}`)}
                    onClick={() => { dialog.destroy(); void react(request.messageId, '', group.emoji); }}>{avatar}<span>{person.name} <small>{t('Remove', 'Remover')}</small></span></Button>
                : <div key={index} className="message-action-list-row">{avatar}<span>{person.name}</span></div>;
            }) : <BodyText>{t('No reactions.', 'Não há reações.')}</BodyText>}
          </div> });
      } catch (error) { if (current()) toast.error(errorMessage(error)); }
    },
    onSelectionChange: change => {
      if (current() && change.chatId === chatId && change.items.length <= MESSAGE_SELECTION_LIMIT) setSelection({ view, change });
    },
    onVotePoll: async (request, signal) => {
      try {
        if (!current() || request.chatId !== chatId) throw new Error(t('The chat changed.', 'A conversa mudou.'));
        const detail = await messageDetail(archiveBinding, chatId, request.messageId, signal);
        const menu = await readMessageMenu(binding, chatId, request.messageId, signal);
        const poll = detail.payload?.kind === 'poll' ? detail.payload.poll : undefined;
        if (!poll) throw new Error(t('The poll is unavailable.', 'A sondagem está indisponível.'));
        const options = request.optionIds.map(id => poll.options.find(option => option.id === id)?.name);
        if (options.some(name => name === undefined)) throw new Error(t('Choose an option from this poll.', 'Escolhe uma opção desta sondagem.'));
        signal.throwIfAborted();
        await sendMessageAction(binding, chatId, menu.message.providerMessageId, 'vote', { options }, undefined, () => current() && !signal.aborted);
        post('operator-poll-accepted', { messageId: request.messageId, optionIds: request.optionIds });
        changed('vote', request.messageId);
        return await readRow(request.messageId, signal);
      } catch (error) {
        if (current() && !signal.aborted) toast.error(errorMessage(error));
        throw error;
      }
    }
  } : undefined;
  const overlay = binding && popup ? <MessageReactionPopover key={popup.messageId} request={popup} close={closeReaction}
    restoreFocus={focusFrame} choose={emoji => {
      closeReaction();
      focusFrame();
      void react(popup.messageId, popup.own === emoji ? '' : emoji, popup.own ?? '');
    }} /> : null;
  return { bar, overlay, transcript, fromMenu, forward, deleteMessages, changed, pinsRevision, refreshPins,
    select: () => post('set-selection', { active: true }),
    jump: (messageId: string, focus = true) => post('operator-jump-message', { messageId, focus }) };
}

function starredActionTitle() {
  return t('Star messages', 'Marcar mensagens com estrela');
}

async function apiMedia(binding: string, chatId: string, id: string) {
  const response = await fetch(withQueryParams('/api/v1/chat/archive/media/' + encodeURIComponent(id) + '/download', {
    runtimeBindingId: binding, perspective: chatId.endsWith('@g.us') ? undefined : 'account'
  }), { credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) throw new Error(t('The media is unavailable.', 'O ficheiro multimédia está indisponível.'));
  return response.blob();
}
