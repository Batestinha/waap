import type { TrackSend } from './usePendingSends';
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, ConfirmationDialog } from '#ui';
import { ChevronLeft, ChevronRight, Pencil, Plus, X } from '#ui/icons';
import { CircleDashed, FileVideo } from 'lucide-react';
import { FileText, RotateCw, Send, Smile, Upload } from '../../components/ActionSymbols';
import { errorMessage } from '../../api/client';
import { ComposerEditor, type ComposerEditorHandle } from './ComposerEditor';
import { ComposerPickerPopover } from './ComposerPickerPopover';
import { EmojiPicker } from './emoji/EmojiPicker';
import type { ComposerMember } from './composerDocument';
import {
  buildTrayPlan, canViewOnce, isTrayPhoto, mediaTrayLimit, prepareTrayItems, reorderTrayItems, sendTrayMessage,
  UnreadableTrayPhoto, type MediaQuote, type MediaTrayDraft, type TrayItem
} from './mediaTray';

const PhotoEditor = lazy(() => import('./ComposerPhotoEditor'));

function TrayPreview({ item, large = false }: { item: TrayItem; large?: boolean }) {
  const [preview, setPreview] = useState<{ file: File; url: string }>();
  useEffect(() => {
    if (item.kind === 'document' || typeof URL.createObjectURL !== 'function') return;
    const url = URL.createObjectURL(item.file);
    setPreview({ file: item.file, url });
    return () => URL.revokeObjectURL(url);
  }, [item.file, item.kind]);
  const url = preview?.file === item.file && preview.url;
  if (item.kind !== 'document' && url) {
    if (item.file.type.startsWith('image/')) return <img src={url} alt={large ? item.file.name : ''} draggable={false}/>;
    if (item.file.type.startsWith('video/')) {
      return <video src={url} controls={large} muted={!large} playsInline preload="metadata" aria-label={large ? item.file.name : undefined}/>;
    }
  }
  return <div className="composer-tray-document">
    <FileText size={large ? 42 : 22}/>
    {large && <><strong>{item.file.name}</strong><small>{Math.ceil(item.file.size / 1024).toLocaleString()} KiB</small></>}
  </div>;
}

interface Props {
  runtimeBindingId: string;
  chatId: string;
  draft: MediaTrayDraft;
  quote: MediaQuote;
  reply?: ReactNode;
  pt: boolean;
  albums: boolean;
  canSend: boolean;
  dragging: boolean;
  members?: ComposerMember[] | undefined;
  onChange(draft: MediaTrayDraft): void;
  onAdd(files: File[]): void;
  onClose(discarded: boolean): void;
  onQueued(): void;
  trackSend?: TrackSend | undefined;
  onQuoteSent(quotedMessageId: string): void;
  onBusy(busy: boolean): void;
}

export function ComposerMediaTray(props: Props) {
  const { draft, pt, members, onChange } = props;
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [editing, setEditing] = useState(false);
  const [picker, setPicker] = useState(false);
  const running = useRef<AbortController | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<ComposerEditorHandle>(null);
  const dragged = useRef<string | null>(null);
  const active = draft.items.find(item => item.id === draft.selected) ?? draft.items[0]!;
  const activeIndex = draft.items.indexOf(active);
  const locked = busy || Boolean(draft.plan);
  const viewOnceAvailable = canViewOnce(draft.items);
  const captionTooLong = draft.items.some(item => item.caption.text.length > 4000);

  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    closeButton.current?.focus();
    return () => {
      running.current?.abort();
      latest.current.onBusy(false);
    };
  }, []);

  const setItem = (change: Partial<TrayItem>, notice: Partial<MediaTrayDraft> = {}) => onChange({
    ...draft, items: draft.items.map(item => item === active ? { ...item, ...change } : item), ...notice
  });
  const move = (id: string, to: number) => {
    const from = draft.items.findIndex(item => item.id === id);
    onChange({ ...draft, items: reorderTrayItems(draft.items, from, to), selected: id });
  };
  const remove = (item: TrayItem) => {
    if (draft.items.length === 1) { setDiscard(true); return; }
    const items = draft.items.filter(candidate => candidate !== item);
    onChange({ ...draft, items, selected: item === active ? items[Math.min(activeIndex, items.length - 1)]!.id : active.id,
      ...(draft.unreadable === item.id ? { unreadable: undefined } : {}) });
  };
  const close = () => { if (!busy) { if (editing) setEditing(false); else setDiscard(true); } };
  const send = async () => {
    if (running.current || !props.canSend || captionTooLong || draft.unreadable) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setBusy(true);
    setPicker(false);
    props.onBusy(true);
    let remaining = { ...draft, error: undefined } as MediaTrayDraft;
    onChange(remaining);
    try {
      if (!remaining.plan) {
        await prepareTrayItems(remaining.items, signal);
        signal.throwIfAborted();
        remaining = { ...remaining, plan: buildTrayPlan(remaining.items, props.quote, draft.viewOnce && viewOnceAvailable, props.albums) };
        onChange(remaining);
      }
      const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
      for (const message of remaining.plan!) {
        await sendTrayMessage(target, message, pt, signal, () => latest.current.onQueued(), props.trackSend);
        signal.throwIfAborted();
        const sent = new Set(message.items.map(item => item.id));
        const items = remaining.items.filter(item => !sent.has(item.id));
        remaining = { ...remaining, items,
          selected: sent.has(remaining.selected) ? items[0]?.id ?? '' : remaining.selected,
          original: remaining.original && !sent.has(remaining.original.id) ? remaining.original : undefined,
          plan: remaining.plan!.slice(1) };
        onChange(remaining);
        if (message.quote.quotedMessageId) latest.current.onQuoteSent(message.quote.quotedMessageId);
      }
      latest.current.onClose(false);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof UnreadableTrayPhoto) {
        onChange({ ...remaining, selected: error.id, unreadable: error.id });
      } else {
        const failedItem = remaining.plan?.[0]?.items[0];
        onChange({ ...remaining, selected: failedItem?.id ?? remaining.selected, error: errorMessage(error) });
      }
    } finally {
      running.current = null;
      if (!signal.aborted) {
        setBusy(false);
        latest.current.onBusy(false);
      }
    }
  };
  const unreadable = () => {
    setEditing(false);
    onChange({ ...draft, unreadable: active.id, selected: active.id });
  };
  const caption = pt ? 'Legenda' : 'Caption';
  const markUnreadable = draft.unreadable === active.id;
  const count = draft.items.length;
  const retry = Boolean(draft.error && draft.plan);
  const sendLabel = retry ? (pt ? `Tentar novamente (${count})` : `Retry (${count})`)
    : pt ? `Enviar ${count} ${count === 1 ? 'item' : 'itens'}` : `Send ${count} ${count === 1 ? 'item' : 'items'}`;
  const viewOnceLabel = pt ? 'Ver uma vez' : 'View once';
  const gifLabel = pt ? 'Enviar como GIF' : 'Send as GIF';
  const moveLeft = pt ? 'Mover para a esquerda' : 'Move left';
  const moveRight = pt ? 'Mover para a direita' : 'Move right';
  const closePicker = () => {
    setPicker(false);
    editor.current?.focus();
  };
  return <section className="composer-media-tray" aria-label={pt ? 'Pré-visualização de anexos' : 'Attachment preview'}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && !discard && !editing) {
        event.preventDefault();
        if (picker) closePicker();
        else close();
      }
    }}>
    <header className="composer-tray-header">
      <Button ref={closeButton} variant="text" aria-label={pt ? 'Fechar anexos' : 'Close attachments'} icon={<X size={20}/>}
        disabled={busy} onClick={close}/>
      <strong title={active.file.name}>{active.file.name}</strong>
      {isTrayPhoto(active) && !locked && !markUnreadable && <>
        <Button size="small" aria-pressed={active.hd} title={pt ? 'Qualidade HD' : 'HD quality'}
          onClick={() => setItem({ hd: !active.hd, prepared: undefined })}>HD</Button>
        <Button variant="text" icon={<Pencil size={18}/>} aria-label={pt ? 'Editar fotografia' : 'Edit photo'} onClick={() => setEditing(true)}/>
      </>}
    </header>
    <div className="composer-tray-preview"><TrayPreview key={active.id} item={active} large/></div>
    <div className="composer-tray-bottom">
      {props.reply}
      {draft.error && <Alert tone={draft.plan ? 'error' : 'warning'} title={draft.error}/>}
      {markUnreadable && <Alert tone="warning" title={pt ? 'Não foi possível abrir esta fotografia.' : 'Could not open this photo.'}
        action={<Button onClick={() => setItem({ kind: 'document', prepared: undefined }, { unreadable: undefined, viewOnce: false })}>
          {pt ? 'Enviar como documento' : 'Send as document'}</Button>}/>}
      {captionTooLong && <Alert tone="warning" title={pt ? 'Usa até 4000 caracteres por legenda.' : 'Use up to 4,000 characters per caption.'}/>}
      <div className="composer-tray-caption">
        <div className="composer-entry">
          <ComposerPickerPopover open={picker && !locked} onOpenChange={setPicker} onEscape={closePicker}
            trigger={<Button variant="text" aria-label="Emoji" icon={<Smile size={22}/>} disabled={locked}/>}>
            {picker && !locked && <div className="composer-picker">
              <EmojiPicker disabled={locked} onClose={closePicker} onPick={(value, { keyboard, trusted }) => {
                editor.current?.insert(value, trusted, !keyboard);
                if (keyboard) closePicker();
              }}/>
            </div>}
          </ComposerPickerPopover>
          <ComposerEditor key={active.id} label={caption} placeholder={pt ? 'Adiciona uma legenda…' : 'Add a caption…'}
            disabled={locked} formattable sendOnEnter={false} members={members} value={active.caption} handleRef={editor}
            onChange={value => setItem({ caption: value })} onSend={() => { if (!busy) void send(); }}/>
        </div>
        {!locked && count === 1 && active.kind === 'media' && active.file.type.startsWith('video/') &&
          <Button size="small" variant={active.gif ? 'tonal' : 'text'} icon={<FileVideo size={18}/>}
            aria-label={gifLabel} aria-pressed={Boolean(active.gif)} title={gifLabel}
            onClick={() => setItem({ gif: !active.gif }, { viewOnce: false })}/>}
        {!locked && viewOnceAvailable &&
          <Button size="small" variant={draft.viewOnce ? 'tonal' : 'text'} icon={<CircleDashed size={18}/>}
            aria-label={viewOnceLabel} aria-pressed={draft.viewOnce} title={viewOnceLabel}
            onClick={() => onChange({ ...draft, viewOnce: !draft.viewOnce })}/>}
        <Button className="composer-tray-send" variant="primary" circular icon={retry ? <RotateCw size={18}/> : <Send size={18}/>}
          aria-label={sendLabel} aria-keyshortcuts="Control+Enter" title={sendLabel} busy={busy}
          disabled={!props.canSend || captionTooLong || Boolean(draft.unreadable)} onClick={() => void send()}>
          <span className="composer-tray-count" aria-hidden="true">{count}</span>
        </Button>
      </div>
      {members && active.caption.mentionAll && !locked &&
        <Button className="composer-tray-mention-all" size="small" variant="tonal" icon={<X size={14}/>}
          aria-label={pt ? 'Remover menção a todos' : 'Remove everyone mention'}
          onClick={event => editor.current?.mentionAll(false, event.nativeEvent.isTrusted)}>{pt ? 'Todos' : 'Everyone'}</Button>}
      <div className="composer-tray-filmstrip">
        <div className="composer-tray-strip" aria-label={pt ? 'Anexos' : 'Attachments'}>
          {draft.items.map((item, index) => <div key={item.id} className="composer-tray-thumbnail" draggable={!locked}
            onDragStart={event => {
              dragged.current = item.id;
              event.dataTransfer.setData('application/x-waap-tray-item', item.id);
              event.dataTransfer.effectAllowed = 'move';
            }} onDragEnd={() => { dragged.current = null; }}
            onDragOver={event => { if (dragged.current && !locked) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } }}
            onDrop={event => { if (dragged.current && !locked) { event.preventDefault(); move(dragged.current, index); dragged.current = null; } }}>
            <Button className="composer-tray-select" aria-pressed={active === item} title={item.file.name} disabled={busy}
              aria-label={`${item.file.name} (${index + 1}/${count})`} onClick={() => onChange({ ...draft, selected: item.id })}
              onKeyDown={event => {
                if (locked || !event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                event.preventDefault();
                const button = event.currentTarget;
                move(item.id, index + (event.key === 'ArrowLeft' ? -1 : 1));
                requestAnimationFrame(() => { if (button.isConnected) button.focus(); });
              }} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"><TrayPreview item={item}/></Button>
            {!locked && <Button className="composer-tray-remove" variant="text" circular size="small" icon={<span className="composer-tray-remove-mark"><X size={12}/></span>}
              aria-label={pt ? `Remover ${item.file.name}` : `Remove ${item.file.name}`}
              onClick={() => remove(item)}/>}
          </div>)}
          {!locked && <Button variant="text" aria-label={pt ? 'Adicionar ficheiros' : 'Add files'} icon={<Plus size={20}/>}
            disabled={count >= mediaTrayLimit} onClick={() => input.current?.click()}/>}
          <input ref={input} hidden type="file" multiple onChange={event => {
            props.onAdd(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = '';
          }}/>
        </div>
        {!locked && count > 1 && <div className="composer-tray-move">
          <Button variant="text" size="small" icon={<ChevronLeft size={16}/>} disabled={activeIndex === 0}
            aria-label={moveLeft} title={moveLeft} onClick={() => move(active.id, activeIndex - 1)}/>
          <Button variant="text" size="small" icon={<ChevronRight size={16}/>} disabled={activeIndex === count - 1}
            aria-label={moveRight} title={moveRight} onClick={() => move(active.id, activeIndex + 1)}/>
        </div>}
      </div>
    </div>
    {props.dragging && !locked && <div className="composer-drop-overlay" role="status"><Upload size={24}/>
      {pt ? 'Larga os ficheiros aqui' : 'Drop files here'}
    </div>}
    <ConfirmationDialog open={discard} title={pt ? 'Descartar os anexos?' : 'Discard attachments?'} onDismiss={() => setDiscard(false)}
      confirm={{ label: pt ? 'Descartar' : 'Discard', destructive: true, onPress: () => props.onClose(true) }}/>
    {editing && <Suspense fallback={<span role="status">{pt ? 'A abrir o editor…' : 'Opening editor…'}</span>}>
      <PhotoEditor key={active.id} file={active.file} pt={pt} onDismiss={() => setEditing(false)} onUnreadable={unreadable}
        onDone={file => { setItem({ file, prepared: undefined }); setEditing(false); }}/>
    </Suspense>}
  </section>;
}
