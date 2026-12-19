import type { TrackSend } from './usePendingSends';
import { useComposerPresence } from './composerPresence';
import { ComposerEditor, ComposerFormatBar, type ComposerEditorHandle } from './ComposerEditor';
import { mentionedWids, restoreMentionTokens, type ComposerValue } from './composerDocument';
import { useComposerFiles } from './composerFiles';
import { ComposerMediaTray } from './ComposerMediaTray';
import { ComposerCamera } from './ComposerCamera';
import { ComposerContactPicker } from './ComposerContactPicker';
import { contactPhone, contactVCard, type ShareableContact } from './contactCards';
import { addTrayFiles, emptyCaption, type MediaTrayDraft, type MediaQuote } from './mediaTray';
import { MAX_POLL_OPTIONS, PollOptions } from './PollOptions';
import {
  Field, useFeedback, Alert, Button, Card, DialogPanel, ConfirmationDialog, Checkbox, Accordion, Form, Input, InputNumber, Popover,
  Segmented, ComboBox, Space, Tag, BodyText, TextArea,
} from "#ui";
import { ComposerPickerPopover } from './ComposerPickerPopover';

import { ActionIcon } from '../../components/ActionIcon';
import { PluginAttribution } from '../../components/PluginContribution';
import { InlinePanel, type PanelHost } from './ChatPanels';
import { loadComposerCapabilities, type ConversationCapabilities as Capability } from "./conversationCapabilities";
import { FavoriteStickerPicker } from "./FavoriteStickerPicker";
import type { EditSelection, ReplySelection } from "./useMessageMenu";
import { sessionDrafts } from '../../app/sessionDrafts';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

import { Mic, Send, Upload, Smile, Reply } from "../../components/ActionSymbols";
import { Pencil, X } from "#ui/icons";
import { WhatsAppText, whatsAppPlainText, type MessageMenuAction } from '@topomare/archive-ui';
import { applyComposerFormat, composerShortcut, type ComposerFormat } from './composerFormatting';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { StringListInput } from '../../components/SchemaForm';
import { useOperatorDraftActivity } from '../../app/editActivity';
import { EmojiPicker } from './emoji/EmojiPicker';
import { createVoiceRecorder, type VoiceDraft, type VoiceRecorderState } from './voiceRecorder';
import { VoiceRecorderBar, voiceRecorderNotice } from './VoiceRecorderBar';
import type { QuickReply } from './quickReplies';
import { prepareVoiceSend } from './voiceMessages';

interface Attachment {id:string;filename:string;mimeType:string;sizeBytes:number}
interface Delivery {id:string;status:string;lastError:string|null;providerMessageId:string|null}
const LABELS:Record<string,string> = {text:'Text',media:'Photo, video or audio',document:'Document',sticker:'Sticker', 'sticker-pack':'Sticker pack',poll:'Poll',event:'Event',location:'Location',contacts:'Contact cards'};

import { NativeActionsPanel } from './NativeActionsPanel';
import { PluginComposerTool } from './PluginComposerTool';
import type { ChatSurfaceComposerTool, ComposerDraft } from '../../../../chatSurfacesContract';
import type { OperatorComposerDraft, StoredComposerDraft } from '../../../../operatorComposerDrafts';
import { messagePreviewUrls, parsePreviewUrl } from '../../../../../whatsappControls/messagePreviewUrl';

const StickerEditor = lazy(() => import('./ComposerPhotoEditor'));
type EventCall = 'none' | 'voice' | 'video';

const draftPath = '/api/v1/whatsapp/composer-draft';
type LinkPreview = { url: string; title: string; description: string };

const noDismissedPreviews: string[] = [];

function persistedDraft(value: { text: string; mentions: string[]; mentionTokens?: ComposerValue['tokens'] | undefined; mentionAll: boolean;
  replyTo?: string | undefined; replyContext: ReplySelection | null; dismissedPreviews: string[] }): OperatorComposerDraft | null {
  if (!value.text.trim() && !value.mentionAll && !value.replyTo) return null;
  const context = value.replyContext?.messageId === value.replyTo ? value.replyContext : null;
  return {
    text: value.text, mentions: value.mentions, mentionTokens: value.mentionTokens, mentionAll: value.mentionAll,
    reply: value.replyTo ? { messageId: value.replyTo, ...(context ? { sourceChatId: context.sourceChatId,
      author: context.author.slice(0, 512), text: context.text.slice(0, 4000) } : {}) } : null,
    ...(value.dismissedPreviews.length ? { dismissedPreviews: value.dismissedPreviews.slice(-32) } : {})
  };
}

export function MessageComposer(props:{runtimeBindingId:string;chatId:string;label?:string; presenceActive?: boolean; chatSurface?: RefObject<HTMLElement | null>; onQueued?:()=>void;trackSend?: TrackSend | undefined;compact?:boolean;panelHost?:PanelHost;reply?:ReplySelection|null;onReplyConsumed?:()=>void;edit?:EditSelection|null;onEditDone?:()=>void;loadLastEdit?:()=>Promise<MessageMenuAction['run'] | undefined>;sharedContact?:{name:string;phone:string}|undefined;onSharedContactConsumed?:()=>void;pluginTools?:ChatSurfaceComposerTool[];senderName?:string;senderControl?:ReactNode;senderReason?:string;onAuthLost?:()=>void}):ReactElement {
  const {toast} = useFeedback();
  const key = `${props.runtimeBindingId}:${props.chatId}`;
  const [eventStarts,setEventStarts]=useState('');
  const [eventEnds,setEventEnds]=useState('');
  const [eventLocation,setEventLocation]=useState('');
  const [eventDescription,setEventDescription]=useState('');
  const [eventCall, setEventCall] = useState<EventCall>('none');
  const [kind,setKind] = useState('text');
  const [replyContext,setReplyContext]=useState<ReplySelection|null>(null);
  const [picker,setPicker]=useState(false);
  const [pickerTab,setPickerTab]=useState('emoji');
  const [cameraKey, setCameraKey] = useState<string>();
  const cameraOpen = cameraKey === key && props.presenceActive !== false;
  useEffect(() => { if (props.presenceActive === false) setCameraKey(undefined); }, [props.presenceActive]);
  const [trayState, setTrayState] = useState<{ key: string; draft?: MediaTrayDraft | undefined }>({ key });
  const trayGeneration = useRef(sessionDrafts.generation());
  const tray = trayState.key === key ? trayState.draft : undefined;
  const trayDraftId = `media:${key}`;
  const trayBusy = useRef(false);
  const fileChoice = useRef<string | undefined>(undefined);
  const setTray = (draft: MediaTrayDraft | undefined) => {
    sessionDrafts.save(trayDraftId, draft, trayGeneration.current);
    setTrayState({ key, draft });
  };
  const [replyTo,setReplyTo] = useState<string|undefined>();
  const [messageOptions,setMessageOptions] = useState<Array<{value:string;label:string}>>([]);
  const [composerValue,setComposerValue] = useState<ComposerValue>({ text: '', tokens: [], mentionAll: false });
  const { text, tokens: mentionTokens, mentionAll } = composerValue;
  const [dismissedPreviews, setDismissedPreviews] = useState(noDismissedPreviews);
  const [previewResult, setPreviewResult] = useState<{ key: string; url: string; preview: LinkPreview | null } | null>(null);
  const [draftKey, setDraftKey] = useState('');
  const draftSession = useRef<{ key: string; generation: number; baseline: string; updatedAt: number;
    sendRequest?: OperatorComposerDraft['sendRequest'];
    pending?: StoredComposerDraft | undefined; timer?: number | undefined; flush: (keepalive?: boolean) => void } | null>(null);
  const [mentions,setMentions]=useState<string[]>([]);
  const [multipleAnswers,setMultipleAnswers]=useState(false);
  const [packAttachments,setPackAttachments]=useState<Attachment[]>([]);
  const [sharedContacts, setSharedContacts] = useState<ShareableContact[]>([]);
  const [contactPickerKey, setContactPickerKey] = useState<string>();
  const [stickerPhoto, setStickerPhoto] = useState<{ key: string; file: File }>();
  const [gif,setGif]=useState(false);
  const [options,setOptions] = useState<string[]>([]);
  const [latitude,setLatitude] = useState<number|null>(null);
  const [longitude,setLongitude] = useState<number|null>(null);
  const [voice,setVoice] = useState(false);
  const [viewOnce,setViewOnce] = useState(false);
  const [attachment,setAttachment] = useState<Attachment|null>(null);
  const [busy,setBusy] = useState(false);
  const [retrySend, setRetrySend] = useState(false);
  const [failure,setFailure] = useState('');
  const [capability,setCapability] = useState<Capability|null>(null);
  const presence = useComposerPresence(props.runtimeBindingId, props.chatId, props.presenceActive !== false && Boolean(capability?.canSend));
  const loadQuickReplies = useCallback((signal: AbortSignal) => api<QuickReply[]>(
    withQueryParams('/api/v1/whatsapp/quick-replies', { runtimeBindingId: props.runtimeBindingId }), { signal }
  ), [props.runtimeBindingId]);
  const [capabilityError,setCapabilityError] = useState('');
  const retryCapabilities = useRef<() => void>(() => {});
  const [delivery,setDelivery] = useState<Delivery[]>([]);
  const [voiceState, setVoiceState] = useState<VoiceRecorderState>({ phase: 'idle', elapsed: 0 });
  const [recordingStream, setRecordingStream] = useState<MediaStream>();
  const recording = voiceState.phase !== 'idle';
  const fileInput = useRef<HTMLInputElement>(null);
  const textArea = useRef<HTMLTextAreaElement|null>(null);
  const compactEditor = useRef<ComposerEditorHandle>(null);
  const focusComposerNow = () => (props.compact ? compactEditor.current : textArea.current)?.focus();
  const focusComposer = () => requestAnimationFrame(focusComposerNow);
  const closePicker = () => { focusComposerNow(); setPicker(false); };
  const request = useRef<{body:string;id:string}|null>(null);
  const activeKey = useRef(key);activeKey.current = key;
  const edit = props.compact && props.edit?.chatId === props.chatId &&
    props.edit.runtimeBindingId === props.runtimeBindingId ? props.edit : null;
  const activeEdit = useRef(edit);activeEdit.current = edit;
  const recorderContext = useRef({ presence, onQueued: props.onQueued, focusComposer });
  recorderContext.current = { presence, onQueued: props.onQueued, focusComposer };
  const stopRecordingPresence = useRef<(() => void) | undefined>(undefined);
  const recorder = useRef<ReturnType<typeof createVoiceRecorder> | null>(null);
  const pt = navigator.language.startsWith('pt');
  recorder.current ??= createVoiceRecorder({
    update: setVoiceState, errorMessage,
    activity: (active, stream) => {
      setRecordingStream(stream);
      if (active) {
        const { presence } = recorderContext.current;
        stopRecordingPresence.current = presence.stop;
        presence.record();
      } else {
        stopRecordingPresence.current?.();
        stopRecordingPresence.current = undefined;
      }
    },
    sent: quotedMessageId => {
      if (quotedMessageId && draftSnapshot.current.replyTo === quotedMessageId) {
        setReplyTo(undefined);
        setReplyContext(null);
      }
      const current = recorderContext.current;
      current.onQueued?.();
      current.focusComposer();
    },
  });
  const voiceRecorder = recorder.current;
  useEffect(() => {
    const draftId = `voice:${key}`;
    const generation = sessionDrafts.generation();
    const draft = sessionDrafts.read<VoiceDraft>(draftId);
    if (!edit && props.presenceActive !== false && draft) {
      voiceRecorder.restore(draft);
      sessionDrafts.save(draftId, undefined, generation);
    }
    window.addEventListener('pagehide', voiceRecorder.stopCapture);
    return () => {
      window.removeEventListener('pagehide', voiceRecorder.stopCapture);
      const saved = voiceRecorder.takeDraft();
      if (saved) sessionDrafts.save(draftId, saved, generation);
    };
  }, [voiceRecorder, key, props.presenceActive, edit]);
  // The pending edit belongs to the selected message, while the chat draft stays in composerValue.
  const [editDraft,setEditDraft] = useState<{target:EditSelection;value:ComposerValue;saving?:boolean;error?:string}|null>(null);
  const editingDraft = editDraft?.target === edit ? editDraft : null;
  const initialEditValue = useMemo((): ComposerValue => ({ text: edit?.text ?? '', tokens: [], mentionAll: false }), [edit]);
  const editValue = editingDraft?.value ?? initialEditValue;
  const savingEdit = useRef<EditSelection|null>(null);
  const lookingUpEdit = useRef(false);

  const draftSnapshot=useRef({kind,eventStarts,eventEnds,eventDescription,eventLocation,eventCall,sharedContacts,replyTo,replyContext,text,mentions: props.compact ? mentionedWids(mentionTokens) : mentions,mentionTokens: props.compact ? mentionTokens : undefined,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment,dismissedPreviews});
  const snapshotKey = useRef('');
  if (draftKey === key) {
    snapshotKey.current = key;
    draftSnapshot.current={kind,eventStarts,eventEnds,eventDescription,eventLocation,eventCall,sharedContacts,replyTo,replyContext,text,mentions: props.compact ? mentionedWids(mentionTokens) : mentions,mentionTokens: props.compact ? mentionTokens : undefined,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment,dismissedPreviews};
  }
  const previewUrl = useMemo(() => {
    if (edit || kind !== 'text' || draftKey !== key) return;
    const url = messagePreviewUrls(text).next().value;
    return url && !dismissedPreviews.includes(url) && parsePreviewUrl(url) ? url : undefined;
  }, [text, edit, kind, draftKey, key, dismissedPreviews]);
  const activePreview = previewResult?.key === key && previewResult.url === previewUrl ? previewResult : null;
  const linkPreview = activePreview?.preview;
  useEffect(() => {
    if (!previewUrl || busy || retrySend || activePreview) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<{ preview: Omit<LinkPreview, 'url'> | null }>('/api/v1/whatsapp/link-preview', {
        method: 'POST', bodyJson: { url: previewUrl }, signal: controller.signal
      }).then(({ preview }) => {
        if (!controller.signal.aborted) setPreviewResult({ key, url: previewUrl, preview: preview ? { ...preview, url: previewUrl } : null });
      }).catch(() => undefined);
    }, 600);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [key, previewUrl, text, busy, retrySend, activePreview]);
  useOperatorDraftActivity({focused:false,dirty:Boolean(text || attachment || tray || recording || (edit && editValue.text !== edit.text)),saving:busy || voiceState.phase === 'sending' || Boolean(editingDraft?.saving)});
  useEffect(() => {
    if (!edit) return;
    presence.stop();
    focusComposer();
  }, [edit]);
  const finishEdit = () => {
    setEditDraft(null);
    props.onEditDone?.();
    focusComposer();
  };
  const cancelEdit = useRef(finishEdit); cancelEdit.current = finishEdit;
  useEffect(() => {
    if (!edit || typeof document === 'undefined') return;
    // The edit box takes the focus a moment after it opens. Until then Escape must not reach the page, which closes the chat.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || savingEdit.current === edit) return;
      if (event.target instanceof Element && event.target.closest('.message-composer')) return;
      // Open menus and dialogs close first. Hidden ones stay in the page and don't count.
      const layers = document.querySelectorAll('[aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]');
      if ([...layers].some(layer => layer.getClientRects().length)) return;
      event.preventDefault();
      event.stopPropagation();
      cancelEdit.current();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [edit]);
  const saveEdit = async () => {
    if (!edit || !editValue.text.trim() || savingEdit.current === edit) return;
    if (editValue.text === edit.text) { finishEdit(); return; }
    savingEdit.current = edit;
    setEditDraft({ target: edit, value: editValue, saving: true });
    try {
      await edit.save(editValue.text);
      if (activeKey.current === key && activeEdit.current === edit) finishEdit();
    } catch (error) {
      if (activeKey.current === key && activeEdit.current === edit) {
        setEditDraft({ target: edit, value: editValue, error: errorMessage(error) });
      }
    } finally {
      if (savingEdit.current === edit) savingEdit.current = null;
    }
  };
  const editLast = () => {
    const canStart = () => {
      const draft = draftSnapshot.current;
      return activeKey.current === key && !activeEdit.current && draft.kind === 'text' &&
        !draft.text && !draft.mentionAll && !draft.replyTo && !draft.attachment && !draft.packAttachments.length;
    };
    if (!props.loadLastEdit || lookingUpEdit.current || !canStart()) return false;
    lookingUpEdit.current = true;
    void props.loadLastEdit().then(run => { if (canStart()) return run?.(); })
      .catch(() => undefined).finally(() => { lookingUpEdit.current = false; });
    return true;
  };
  useEffect(() => {
    setPicker(false);setEventStarts('');setEventEnds('');setEventDescription('');setEventLocation('');setLatitude(null);setLongitude(null);setMultipleAnswers(false);setPackAttachments([]);setMentions([]);setVoice(false);setViewOnce(false);setGif(false);setSharedContacts([]);setContactPickerKey(undefined);setStickerPhoto(undefined);setEventCall('none');setMessageOptions([]);setKind('text');setReplyTo(undefined);setReplyContext(null);setAttachment(null);setOptions([]);setFailure('');setCapability(null);setDelivery([]);request.current=null;
    setCameraKey(undefined);
    setTrayState({ key, draft: sessionDrafts.read<MediaTrayDraft>(trayDraftId) });
    const saved = sessionDrafts.read<typeof draftSnapshot.current & Pick<OperatorComposerDraft, 'sendRequest'>>(key);
    const initial = saved
      ? { text: saved.text, tokens: saved.mentionTokens ?? restoreMentionTokens(saved.text, saved.mentions), mentionAll: saved.mentionAll }
      : { text: sessionDrafts.get(key), tokens: [], mentionAll: false };
    const dismissed = saved?.dismissedPreviews ?? noDismissedPreviews;
    setComposerValue(initial);
    setDraftKey(key);
    setDismissedPreviews(dismissed);
    setPreviewResult(null);
    if(saved){setEventStarts(saved.eventStarts??'');setEventEnds(saved.eventEnds??'');setEventDescription(saved.eventDescription??'');setEventLocation(saved.eventLocation??'');setEventCall(saved.eventCall??'none');setSharedContacts(saved.sharedContacts??[]);setReplyContext(saved.replyContext ?? null);setKind(saved.kind);setReplyTo(saved.replyTo);setMentions(saved.mentions);setMultipleAnswers(saved.multipleAnswers);setPackAttachments(saved.packAttachments);setOptions(saved.options);setLatitude(saved.latitude);setLongitude(saved.longitude);setVoice(saved.voice);setViewOnce(saved.viewOnce);setGif(saved.gif);setAttachment(saved.attachment);}
    activeKey.current = key;
    setRetrySend(false);
    setDelivery([]);
    const controller = new AbortController();
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    const generation = sessionDrafts.generation();
    const initialUpdatedAt = sessionDrafts.composerMark(key)?.updatedAt ?? 0;
    const local: NonNullable<typeof draftSession.current> = {
      key, generation, updatedAt: initialUpdatedAt, sendRequest: saved?.sendRequest,
      baseline: JSON.stringify(persistedDraft({ ...initial, mentions: saved?.mentions ?? [],
        mentionTokens: props.compact ? initial.tokens : undefined, replyTo: saved?.replyTo,
        replyContext: saved?.replyContext ?? null, dismissedPreviews: dismissed })),
      flush: (keepalive = false) => {
        window.clearTimeout(local.timer);
        const pending = local.pending;
        if (!pending || sessionDrafts.generation() !== generation) return;
        local.pending = undefined;
        const bodyJson = { ...target, ...pending };
        void api(draftPath, { method: 'PUT', bodyJson,
          keepalive: keepalive && new TextEncoder().encode(JSON.stringify(bodyJson)).length <= 60 * 1024 }).catch(() => {
          const fingerprint = JSON.stringify(pending.draft ? { ...pending.draft, sendRequest: undefined } : null);
          if (draftSession.current === local && local.updatedAt === pending.updatedAt && local.baseline === fingerprint) {
            local.pending = pending;
          }
        });
      }
    };
    draftSession.current = local;
    const flushOnHide = () => local.flush(true);
    window.addEventListener('pagehide', flushOnHide);
    void api<{ stored: StoredComposerDraft | null }>(withQueryParams(draftPath, target), { signal: controller.signal }).then(({ stored }) => {
      if (!stored || controller.signal.aborted || sessionDrafts.generation() !== generation || local.updatedAt !== initialUpdatedAt ||
          stored.updatedAt < initialUpdatedAt || (stored.updatedAt === initialUpdatedAt && stored.draft)) return;
      if (snapshotKey.current === key && local.baseline !== JSON.stringify(persistedDraft(draftSnapshot.current))) return;
      const { draft, updatedAt } = stored;
      const tokens = props.compact && draft ? draft.mentionTokens ?? restoreMentionTokens(draft.text, draft.mentions) : [];
      const value = { text: draft?.text ?? '', tokens, mentionAll: draft?.mentionAll ?? false };
      const reply = draft?.reply;
      const context = reply?.sourceChatId ? { messageId: reply.messageId, sourceChatId: reply.sourceChatId,
        targetChatId: props.chatId, text: reply.text ?? '', author: reply.author ?? 'Reply' } : null;
      const dismissedPreviews = draft?.dismissedPreviews ?? noDismissedPreviews;
      local.updatedAt = updatedAt;
      local.sendRequest = draft?.sendRequest;
      local.baseline = JSON.stringify(persistedDraft({ ...value, mentions: draft?.mentions ?? [],
        mentionTokens: props.compact ? tokens : undefined, replyTo: reply?.messageId, replyContext: context, dismissedPreviews }));
      setComposerValue(value);
      setMentions(draft?.mentions ?? []);
      setReplyTo(reply?.messageId);
      setReplyContext(context);
      setDismissedPreviews(dismissedPreviews);
      sessionDrafts.set(key, value.text);
      sessionDrafts.markComposer(key, draft ? value.text.trim() || '…' : '', updatedAt);
    }).catch(() => {});
    let timer:number|undefined;
    setCapabilityError('');
    retryCapabilities.current = loadComposerCapabilities(props.runtimeBindingId, props.chatId, controller.signal, value => {
      setCapability(value);
      setCapabilityError('');
      window.clearInterval(timer);
      if (value.refreshIntervalMs > 0) timer = window.setInterval(() => {
        if (!props.trackSend && document.visibilityState === 'visible') void load();
      }, value.refreshIntervalMs);
    }, error => setCapabilityError(errorMessage(error)));
    void api<{items:unknown[]}>(withQueryParams('/api/v1/chat/archive/messages',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,pageSize:100}),{signal:controller.signal}).then(data => setMessageOptions(asArray(data.items).map(asRecord).map(row => ({value:stringValue(row.waMsgId),label:`${whatsAppPlainText(stringValue(row.bodyPreview,stringValue(row.messageType,'Message')))} · ${stringValue(row.timestamp)}`})))).catch(() => {});
    const load = () => api<Delivery[]>(withQueryParams('/api/v1/whatsapp/delivery',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId}),{signal:controller.signal}).then(rows => {if(!controller.signal.aborted)setDelivery(rows);}).catch(() => {});
    if (!props.trackSend) void load();
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      local.flush();
      if (snapshotKey.current === key) sessionDrafts.save(key, { ...draftSnapshot.current, sendRequest: local.sendRequest }, generation);
      activeKey.current = '';
      controller.abort();
      window.clearInterval(timer);
    };
  },[key]);
  const draft = useMemo(() => persistedDraft(draftSnapshot.current),
    [draftKey, key, text, mentions, mentionTokens, mentionAll, replyTo, replyContext, dismissedPreviews]);
  const draftFingerprint = JSON.stringify(draft);
  useEffect(() => {
    const local = draftSession.current;
    if (!local || draftKey !== key || local.key !== key || local.baseline === draftFingerprint ||
        local.generation !== sessionDrafts.generation()) return;
    local.baseline = draftFingerprint;
    local.sendRequest = undefined;
    local.updatedAt = Math.max(Date.now(), local.updatedAt + 1);
    local.pending = { draft, updatedAt: local.updatedAt };
    sessionDrafts.markComposer(key, draft ? draft.text.trim() || '…' : '', local.updatedAt);
    window.clearTimeout(local.timer);
    if (draft) local.timer = window.setTimeout(local.flush, 2000);
    else {
      local.flush();
      if (dismissedPreviews.length) setDismissedPreviews(noDismissedPreviews);
      setPreviewResult(null);
    }
  }, [key, draftKey, draftFingerprint]);
  useEffect(()=>{
    if(props.reply?.targetChatId!==props.chatId)return;
    setReplyTo(props.reply.messageId);setReplyContext(props.reply);setKind('text');props.onReplyConsumed?.();focusComposer();
  },[props.reply?.messageId,key]);
  const updateText = (value: string | ComposerValue, trusted = false) => {
    const nextText = typeof value === 'string' ? value : value.text;
    setRetrySend(false);
    setComposerValue(typeof value === 'string' ? current => ({ ...current, text: value }) : value);
    sessionDrafts.set(key, nextText);
    if (trusted) {
      if (kind === 'text' || kind === 'media' || kind === 'document') presence.edit(nextText);
      else presence.stop();
    }
  };
  const changeComposer = (value: ComposerValue, trusted: boolean) => {
    updateText(value, trusted && value.text !== text);
  };
  const availableTools = capability?.canSend ? (props.pluginTools ?? []).filter(tool =>
    capability.messageKinds.includes(tool.draftKind ?? 'text')) : [];
  const pollTool = props.panelHost?.panels.find(slot => slot.placement === 'poll');
  const [managed, setManaged] = useState(false);
  const identifyTool = (tool: ChatSurfaceComposerTool) => JSON.stringify([tool.pluginId, tool.id, tool.contextKey, tool.contextChoices, tool.input]);
  const [pluginToolKey, setPluginToolKey] = useState('');
  const [replacement, setReplacement] = useState<{ draft: ComposerDraft; toolKey: string } | null>(null);
  const pluginTool = availableTools.find(tool => identifyTool(tool) === pluginToolKey);
  useEffect(() => {
    if (!pluginTool) {
      setPluginToolKey('');
      setReplacement(null);
    }
  }, [pluginTool]);
  const useDraft = (draft: ComposerDraft) => {
    const local = (iso: string) => {
      const date = new Date(iso);
      return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    };
    setAttachment(null);
    setPackAttachments([]);
    setOptions([]);
    setReplyTo(undefined);
    setReplyContext(null);
    setMentions([]);
    setVoice(false);
    setViewOnce(false);
    setGif(false);
    setKind(draft.kind);
    let draftText: string;
    if (draft.kind === 'poll') {
      draftText = draft.question;
      setOptions(draft.options);
      setMultipleAnswers(Boolean(draft.multipleAnswers));
    } else if (draft.kind === 'event') {
      draftText = draft.title;
      setEventStarts(local(draft.startsAt));
      setEventEnds(draft.endsAt ? local(draft.endsAt) : '');
      setEventDescription(draft.description ?? '');
      setEventLocation(draft.location ?? '');
      setEventCall('none');
    } else if (draft.kind === 'location') {
      draftText = draft.name ?? '';
      setLatitude(draft.latitude);
      setLongitude(draft.longitude);
    } else draftText = draft.text;
    updateText({ text: draftText, tokens: [], mentionAll: false });
    setPluginToolKey('');
    setReplacement(null);
    focusComposer();
  };
  const pluginPanel = pluginTool ? <PluginComposerTool key={pluginToolKey} tool={pluginTool} runtimeBindingId={props.runtimeBindingId} chatId={props.chatId}
    {...(props.senderName ? { senderName: props.senderName } : {})} onAuthLost={props.onAuthLost ?? (() => {})} onClose={() => setPluginToolKey('')}
    onUse={draft => {
      if (text.trim() || kind !== 'text' || attachment || packAttachments.length || replyTo) setReplacement({ draft, toolKey: pluginToolKey });
      else useDraft(draft);
    }} /> : null;
  // WhatsApp formats text and captions itself; the composer only edits the markers.
  const formattable = kind === 'text' || kind === 'media' || kind === 'document';
  const format = (choice:ComposerFormat) => {
    const element = textArea.current;
    const edit = applyComposerFormat(text, element?.selectionStart ?? text.length, element?.selectionEnd ?? text.length, choice);
    updateText(edit.value);
    requestAnimationFrame(() => {const node=textArea.current;if(node){node.focus();node.setSelectionRange(edit.selectionStart,edit.selectionEnd);}});
  };
  const formatShortcut = (event:KeyboardEvent<HTMLTextAreaElement>) => {
    const choice = formattable ? composerShortcut(event) : undefined;
    if(!choice)return false;
    event.preventDefault();format(choice);return true;
  };
  useEffect(() => {
    if (!props.sharedContact) return;
    const phone = contactPhone(props.sharedContact.phone);
    if (phone) {
      setSharedContacts([{ id: phone, phone, name: props.sharedContact.name.trim() || '+' + phone }]);
      setKind('contacts');
    } else {
      setContactPickerKey(key);
    }
    props.onSharedContactConsumed?.();
  }, [key, props.sharedContact, props.onSharedContactConsumed]);

  const upload = async (file:File,uploadKind=kind) => {
    const startedKey=key;setBusy(true);setFailure('');setRetrySend(false);if(uploadKind !== 'sticker-pack')setAttachment(null);
    try {
      const stored=await api<Attachment>(withQueryParams('/api/v1/whatsapp/attachments',{runtimeBindingId:props.runtimeBindingId,filename:file.name,mimeType:(file.type || 'application/octet-stream').split(';')[0] ?? 'application/octet-stream',...(['sticker','sticker-pack'].includes(uploadKind) ? {sticker:'true'} : {})}),{method:'POST',headers:{'content-type':'application/octet-stream'},body:file});
      if(activeKey.current === startedKey){if(uploadKind === 'sticker-pack')setPackAttachments(current=>[...current,stored]);else setAttachment(stored);setVoice(false);}
    } catch(error) {if(activeKey.current === startedKey)setFailure(errorMessage(error));} finally {if(activeKey.current === startedKey)setBusy(false);}
  };
  const addFiles = (files: File[], options?: { document?: boolean; gif?: boolean }) => {
    if (!files.length || trayBusy.current || tray?.plan) return;
    const caption = props.compact ? composerValue : { ...composerValue, tokens: restoreMentionTokens(text, mentions) };
    const next = addTrayFiles(tray, files, caption, pt, options);
    if (!next) {
      toast.warning(pt ? 'Escolhe ficheiros não vazios até 100 MiB.' : 'Choose non-empty files up to 100 MiB.');
      return;
    }
    if (!tray) {
      updateText(emptyCaption);
      setMentions([]);
      setPicker(false);
      presence.stop();
    }
    setTray(next);
  };
  const fileDrop = useComposerFiles(props.chatSurface,
    Boolean(!edit && props.presenceActive !== false && capability?.canSend && !busy && !recording && !cameraOpen && !tray?.plan),
    addFiles);
  const quote: MediaQuote = replyTo ? {
    quotedMessageId: replyTo,
    ...(replyContext && replyContext.sourceChatId !== props.chatId ? { quotedChatId: replyContext.sourceChatId } : {})
  } : {};
  const trackOutgoing = props.trackSend;
  const trackSend: TrackSend | undefined = trackOutgoing && ((requestId, content, retry, quotePreview, consumeDraft) =>
    trackOutgoing(requestId, content, retry, quotePreview ?? replyContext ?? undefined, consumeDraft));
  const record = () => {
    if (!capability?.canSend || busy || activeEdit.current || props.presenceActive === false) return;
    presence.stop();
    setPicker(false);
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    void voiceRecorder.start(prepareVoiceSend(target, quote, pt, trackSend), replyTo);
  };
  const recorderBar = recording && <VoiceRecorderBar recorder={voiceRecorder} state={voiceState} stream={recordingStream}
    canSend={Boolean(capability?.canSend)} onDismiss={focusComposer}/>;
  const voiceNotice = voiceState.phase === 'idle' && voiceState.notice
    ? <Alert withIcon tone="error" title={voiceRecorderNotice(voiceState.notice, pt)}/> : null;
  const micLabel = pt ? 'Gravar mensagem de voz' : 'Record voice message';
  const canRecord = typeof MediaRecorder !== 'undefined' && Boolean(capability?.canSend) && !busy;
  const pollOptions = kind === 'poll' ? options.map(option => option.trim()).filter(Boolean) : [];
  const duplicatePollOptions = new Set(pollOptions).size !== pollOptions.length;
  const validPoll = Boolean(text.trim()) && pollOptions.length >= 2 && pollOptions.length <= MAX_POLL_OPTIONS && !duplicatePollOptions;
  const pollFields = <>
    <PollOptions value={options} onChange={setOptions}/>
    {duplicatePollOptions && <Alert tone="error" title="Poll options must be unique." />}
    <Checkbox checked={multipleAnswers} onChange={event=>setMultipleAnswers(event.target.checked)}>Allow multiple answers</Checkbox>
  </>;
  const submit = async () => {
    const startedKey=key;
    if (sendDisabled) return;
    setRetrySend(false);
    if(kind==='event'&&(!Number.isFinite(Date.parse(eventStarts))||Boolean(eventEnds&&(!Number.isFinite(Date.parse(eventEnds))||Date.parse(eventEnds)<=Date.parse(eventStarts))))){setFailure('Choose valid event start and end times.');return;}
    if (replyTo && (kind === 'poll' || kind === 'event')) {
      setFailure('Remove the quote or choose a message type that supports replies.');
      return;
    }
    const wids = props.compact ? mentionedWids(mentionTokens) : mentions;
    const local = draftSession.current;
    const sendingDraft = persistedDraft(draftSnapshot.current);
    const sendingFingerprint = JSON.stringify(sendingDraft);
    const savedRequest = kind === 'text' && local?.baseline === sendingFingerprint ? local.sendRequest : undefined;
    const preview = savedRequest ? savedRequest.urlPreview : linkPreview ?? undefined;
    const caption = kind !== 'sticker' && text ? { caption: text,
      ...(props.compact && text.trim() && (wids.length || mentionAll) ? { mentionedWids: wids, mentionAll } : {}) } : {};
    const message = kind === 'text' ? {kind,text,mentionedWids:wids,mentionAll,...(preview ? { urlPreview: preview } : {})} : ['media','document','sticker'].includes(kind) ? {kind,attachmentId:attachment?.id,voice,viewOnce,gif,...caption}
      : kind === 'sticker-pack' ? {kind,name:text,attachmentIds:packAttachments.map(item=>item.id)} : kind === 'poll' ? {kind,question:text,options:pollOptions,allowMultipleAnswers:multipleAnswers} : kind === 'event' ? {kind,title:text,startsAt:new Date(eventStarts).toISOString(),...(eventEnds?{endsAt:new Date(eventEnds).toISOString()}:{}),description:eventDescription,location:eventLocation,...(eventCall !== 'none' ? { call: eventCall } : {}),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone} : kind === 'location' ? {kind,latitude,longitude,name:text} : {kind,vcards:sharedContacts.map(contactVCard)};
    const content = replyTo ? { ...message, quotedMessageId: replyTo,
      ...(replyContext && replyContext.sourceChatId !== props.chatId ? { quotedChatId: replyContext.sourceChatId } : {}) } : message;
    const fingerprint=JSON.stringify({key,content});
    const requestId = savedRequest?.id ??
      (kind !== 'text' && request.current?.body === fingerprint ? request.current.id : crypto.randomUUID());
    request.current = { body: fingerprint, id: requestId };
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    if (local && sendingDraft && kind === 'text' && !savedRequest) {
      local.baseline = sendingFingerprint;
      local.updatedAt = Math.max(Date.now(), local.updatedAt + 1);
      local.sendRequest = { id: requestId, urlPreview: preview };
      local.pending = { draft: { ...sendingDraft, sendRequest: local.sendRequest }, updatedAt: local.updatedAt };
      sessionDrafts.markComposer(startedKey, sendingDraft.text.trim(), local.updatedAt);
    }
    const draftUpdatedAt = local?.updatedAt || undefined;
    let consumed = false;
    const consumeDraft = (serverCleared = false) => {
      if (consumed || !local || local.generation !== sessionDrafts.generation()) return;
      consumed = true;
      if ((local.updatedAt || undefined) !== draftUpdatedAt ||
          (sessionDrafts.composerMark(startedKey)?.updatedAt ?? 0) > local.updatedAt) {
        return;
      }
      window.clearTimeout(local.timer);
      local.pending = undefined;
      local.sendRequest = undefined;
      local.baseline = 'null';
      if (!serverCleared && draftUpdatedAt !== undefined) {
        local.pending = { updatedAt: draftUpdatedAt, draft: null };
        local.flush(true);
      }
      sessionDrafts.save(startedKey, undefined, local.generation);
      sessionDrafts.set(startedKey, '');
      sessionDrafts.markComposer(startedKey, '', local.updatedAt);
      if (activeKey.current !== startedKey || JSON.stringify(persistedDraft(draftSnapshot.current)) !== sendingFingerprint) return;
      if (request.current?.id === requestId) request.current = null;
      updateText({ text: '', tokens: [], mentionAll: false });
      setKind('text');
      setEventStarts('');
      setEventEnds('');
      setEventDescription('');
      setEventLocation('');
      setEventCall('none');
      setSharedContacts([]);
      setReplyTo(undefined);
      setReplyContext(null);
      setAttachment(null);
      setPackAttachments([]);
      setMentions([]);
      setVoice(false);
      setViewOnce(false);
      setGif(false);
      setOptions([]);
      setDismissedPreviews(noDismissedPreviews);
      setPreviewResult(null);
    };
    const send = async () => {
      const tracking = trackSend?.(requestId, content, send, undefined, consumeDraft);
      if (local?.updatedAt === draftUpdatedAt) local?.flush(true);
      presence.stop();
      setBusy(true);setFailure('');
      try {
        const result = await api<{ outboxId: string; draftCleanupFailed?: boolean }>('/api/v1/whatsapp/messages', {
          method: 'POST', bodyJson: { ...target, requestId, content, draftUpdatedAt }
        });
        if (!result?.outboxId) throw new Error('The message queue did not confirm the send.');
        consumeDraft(!result.draftCleanupFailed);
        tracking?.queued(result.outboxId);
        if(activeKey.current === startedKey){
          props.onQueued?.();
          if (!tracking) toast.success('Message queued. Delivery status appears below.');
        }
      } catch (error) {
        tracking?.failed(error);
        if (!tracking && activeKey.current === startedKey) {
          setFailure(errorMessage(error));
          setRetrySend(true);
        }
      } finally { setBusy(false); }
    };
    await send();
  };
  const capabilityAlert = capabilityError && <Alert withIcon tone="warning"
    title={`Could not load sending options. ${capabilityError}`}
    action={<Button size="small" onClick={() => retryCapabilities.current()}>Retry</Button>} />;
  const fileKind=['media','document','sticker','sticker-pack'].includes(kind);
  const sendDisabled = busy || recording || !capability?.canSend ||
    (fileKind && (kind === 'sticker-pack' ? !packAttachments.length || !text.trim() : !attachment)) ||
    (kind === 'text' && !text.trim()) || (kind === 'poll' && !validPoll) ||
    (kind === 'event' && (!text.trim() || !eventStarts || Boolean(eventEnds && new Date(eventEnds) <= new Date(eventStarts)))) ||
    (kind === 'contacts' && !sharedContacts.length) || (kind === 'location' && (latitude === null || longitude === null));
  const composerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (formatShortcut(event) || event.nativeEvent.isComposing || event.key !== 'Enter' || event.repeat) return;
    if (!((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey ||
      props.compact && kind === 'text' && !event.altKey && !event.shiftKey)) return;
    event.preventDefault();
    if (!sendDisabled) void submit();
  };
  const chooseAttachment = (type: string) => {
    if (type === 'contacts') {
      setContactPickerKey(key);
      return;
    }
    if (type === 'camera' && !/Android|iPhone|iPod|iPad/i.test(navigator.userAgent) &&
        !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      setCameraKey(key);
      return;
    }
    const input = fileInput.current;
    const media = type === 'media' || type === 'album';
    const sticker = type === 'sticker' || type === 'sticker-pack';
    if (input && (media || sticker || ['document', 'camera', 'audio', 'gif'].includes(type))) {
      fileChoice.current = type;
      input.accept = media ? 'image/*,video/*' : sticker || type === 'camera' ? 'image/*' :
        type === 'audio' ? 'audio/*' : type === 'gif' ? 'image/gif,video/*' : '';
      input.multiple = media || type === 'document' || type === 'sticker-pack';
      if (type === 'camera') input.setAttribute('capture', 'environment');
      else input.removeAttribute('capture');
      input.click();
    } else {
      setKind(type);
      setAttachment(null);
      setPackAttachments([]);
    }
  };
  const pickFiles = <input hidden ref={fileInput} type="file" onChange={event => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!files.length) return;
    const type = fileChoice.current;
    if (type === 'sticker') {
      setPicker(false);
      setStickerPhoto({ key, file: files[0]! });
      return;
    }
    if (type === 'audio' || type === 'sticker-pack') {
      const next = type === 'audio' ? 'media' : type;
      setKind(next);
      setAttachment(null);
      if (kind !== next) setPackAttachments([]);
      setGif(false);
      setViewOnce(false);
      const limit = type === 'sticker-pack' ? 60 - (kind === next ? packAttachments.length : 0) : 1;
      void (async () => { for (const file of files.slice(0, Math.max(0, limit))) await upload(file, next); })();
    } else addFiles(files, { document: type === 'document', gif: type === 'gif' });
  }}/>;
  const cameraDialog = cameraOpen && <ComposerCamera pt={pt} onDismiss={() => { setCameraKey(undefined); focusComposer(); }}
    onCapture={file => { setCameraKey(undefined); addFiles([file]); }}/>;
  const favorite=async(id:string)=>{
    const startedKey=key;setBusy(true);
    try{const item=await api<Attachment>(`/api/v1/whatsapp/stickers/favorites/${encodeURIComponent(id)}/attachment`,{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId}});if(activeKey.current===startedKey){attachSticker(item);}}
    finally{setBusy(false);}
  };
  const attachSticker = (item: Attachment) => {
    setKind('sticker');
    setAttachment(item);
    setPackAttachments([]);
    setGif(false);
    setVoice(false);
    setViewOnce(false);
    setFailure('');
    setRetrySend(false);
    setPicker(false);
  };
  const clearAttachment = () => {
    setKind('text');
    setAttachment(null);
    setPackAttachments([]);
    setSharedContacts([]);
  };
  const stickerPreview = kind === 'sticker' && attachment && <div className="composer-sticker-preview">
    <img src={withQueryParams(`/api/v1/whatsapp/attachments/${encodeURIComponent(attachment.id)}`, { runtimeBindingId: props.runtimeBindingId })}
      alt={pt ? 'Autocolante para enviar' : 'Sticker to send'}/>
    <Button circular aria-label={pt ? 'Remover autocolante' : 'Remove sticker'} icon={<X size={14}/>}
      disabled={busy} onClick={() => { clearAttachment(); focusComposer(); }}/>
  </div>;
  const stickerDialog = stickerPhoto?.key === key && props.presenceActive !== false &&
    <Suspense fallback={null}><StickerEditor file={stickerPhoto.file} pt={pt} sticker
      onDismiss={() => { setStickerPhoto(undefined); focusComposer(); }}
      onUnreadable={() => {
        setStickerPhoto(undefined);
        setFailure(pt ? 'Não foi possível abrir a fotografia.' : 'Could not open the photo.');
      }}
      onDone={file => {
        setStickerPhoto(undefined);
        setKind('sticker');
        setGif(false);
        setViewOnce(false);
        void upload(file, 'sticker');
      }}/></Suspense>;
  const contactPicker = contactPickerKey === key && props.presenceActive !== false &&
    <ComposerContactPicker key={key} runtimeBindingId={props.runtimeBindingId} pt={pt}
      initial={kind === 'contacts' ? sharedContacts : []}
      onDismiss={() => { setContactPickerKey(undefined); focusComposer(); }}
      onPreview={contacts => {
        setSharedContacts(contacts);
        setKind('contacts');
        setAttachment(null);
        setPackAttachments([]);
        setContactPickerKey(undefined);
      }}/>;
  const contactPreview = kind === 'contacts' && <div className="composer-contact-preview"
    aria-label={pt ? 'Pré-visualização dos contactos' : 'Contact preview'}>
    <ul>{sharedContacts.map(contact => <li key={contact.id}><strong>{contact.name}</strong><small>+{contact.phone}</small></li>)}</ul>
    <div><Button size="small" variant="text" disabled={busy} onClick={() => setContactPickerKey(key)}>
      {pt ? 'Escolher contactos' : 'Choose contacts'}
    </Button></div>
  </div>;
  const eventFields = kind === 'event' && <Space direction="vertical" className="full-width">
    <label>{pt ? 'Início' : 'Starts'} ({Intl.DateTimeFormat().resolvedOptions().timeZone})
      <Input type="datetime-local" aria-label={pt ? 'Início do evento' : 'Event start'} value={eventStarts} onChange={event => setEventStarts(event.target.value)}/>
    </label>
    <label>{pt ? 'Fim (opcional)' : 'Ends (optional)'}
      <Input type="datetime-local" aria-label={pt ? 'Fim do evento' : 'Event end'} value={eventEnds} onChange={event => setEventEnds(event.target.value)}/>
    </label>
    <Input aria-label={pt ? 'Local do evento' : 'Event location'} placeholder={pt ? 'Local (opcional)' : 'Location (optional)'}
      value={eventLocation} onChange={event => setEventLocation(event.target.value)}/>
    <TextArea aria-label={pt ? 'Descrição do evento' : 'Event description'} placeholder={pt ? 'Descrição (opcional)' : 'Description (optional)'}
      value={eventDescription} onChange={event => setEventDescription(event.target.value)}/>
    <Field label={pt ? 'Chamada do WhatsApp' : 'WhatsApp call'}>
      <Segmented aria-label={pt ? 'Chamada do WhatsApp' : 'WhatsApp call'} value={eventCall} onChange={value => setEventCall(value as EventCall)}
        options={[{ value: 'none', label: pt ? 'Sem chamada' : 'None' },
          { value: 'voice', label: pt ? 'Voz' : 'Voice' }, { value: 'video', label: pt ? 'Vídeo' : 'Video' }]}/>
    </Field>
  </Space>;
  const failureAlert = failure ? <Alert withIcon tone="error" title={failure}
    action={retrySend && <Button busy={busy} disabled={recording || !capability?.canSend}
      onClick={() => void submit()}>Retry send</Button>} /> : null;
  const previewCard = linkPreview && <aside className="composer-reply composer-link-preview" aria-label={pt ? 'Pré-visualização da ligação' : 'Link preview'}>
    <div>
      {linkPreview.title && <strong>{linkPreview.title}</strong>}
      {linkPreview.description && <span>{linkPreview.description}</span>}
      <span>{parsePreviewUrl(linkPreview.url)?.hostname}</span>
    </div>
    <Button variant="text" aria-label={pt ? 'Fechar pré-visualização' : 'Dismiss link preview'} icon={<X size={16}/>}
      disabled={busy} onClick={() => setDismissedPreviews(values => [...values, linkPreview.url])}/>
  </aside>;
  const members = !edit && props.chatId.endsWith('@g.us') && capability ? capability.mentionOptions ?? [] : undefined;
  const clearReply = () => { setReplyTo(undefined); setReplyContext(null); };
  const replyPreview = replyTo && <aside className="composer-reply" aria-label="Reply preview">
    <Reply className="composer-reply-icon" size={16} aria-hidden />
    <div>
      <strong>{replyContext?.author ?? 'Reply'}</strong>
      <span>{replyContext?.text !== undefined
        ? <WhatsAppText inline links={false} text={replyContext.text}/>
        : messageOptions.find(item => item.value === replyTo)?.label ?? 'Selected message'}</span>
    </div>
    {!tray?.plan && <Button variant="text" aria-label="Cancel reply" icon={<X size={16}/>} onClick={clearReply}/>}
  </aside>;
  if (tray?.items.length && !edit && props.presenceActive !== false) {
    return <div className={props.compact ? 'composer-tray-host' : 'composer-tray-host composer-tray-standalone'}>
      <ComposerMediaTray key={key} runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} pt={pt} draft={tray}
        quote={quote} reply={replyPreview} members={members} dragging={fileDrop} canSend={Boolean(capability?.canSend)}
        albums={Boolean(capability?.nativeMethods?.includes('sendNativeAlbumPart'))}
        onChange={setTray} onAdd={addFiles} onQueued={() => props.onQueued?.()} trackSend={trackSend}
        onBusy={value => { trayBusy.current = value; }}
        onQuoteSent={id => { if (draftSnapshot.current.replyTo === id) clearReply(); }}
        onClose={discarded => {
          if (discarded && tray.original) {
            updateText(tray.original.caption);
            if (!props.compact) setMentions(mentionedWids(tray.original.caption.tokens));
          }
          setTray(undefined);
          focusComposer();
        }}/>
    </div>;
  }
  if (props.compact) {
    if (!edit && recorderBar) return <section className="message-composer compact-composer whatsapp-composer" aria-label="Message composer">
      <div className="composer-controls">{props.senderControl}</div>
      {recorderBar}
    </section>;
    const attachments = <NativeActionsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} onQueued={()=>props.onQueued?.()} attachments={{items:capability?.attachmentControls??[],choose:chooseAttachment,disabled:busy}}
        plugins={availableTools.length ? {tools:availableTools.filter(tool => tool.placement !== 'event'),choose:tool => setPluginToolKey(identifyTool(tool))} : undefined}/>;
    const emoji = <ComposerPickerPopover open={picker} onOpenChange={setPicker} onEscape={closePicker}
      trigger={<Button variant="text" aria-label={pt ? 'Emojis, GIFs e autocolantes' : 'Emoji, GIFs and stickers'} icon={<Smile size={22}/>}/>}>
      {picker && <div className="composer-picker">
        <Segmented value={pickerTab} onChange={setPickerTab} options={[
          { value: 'emoji', label: 'Emoji' }, { value: 'gif', label: 'GIF' }, { value: 'stickers', label: pt ? 'Autocolantes' : 'Stickers' }
        ]}/>
        {pickerTab === 'stickers' ? <FavoriteStickerPicker key={props.runtimeBindingId} runtimeBindingId={props.runtimeBindingId} disabled={busy}
          onPick={favorite} composer={{ onRecent: attachSticker, onNew: () => chooseAttachment('sticker') }}/>
          : pickerTab === 'gif' ? <div className="composer-gif-upload">
            <p>{pt ? 'Escolhe um GIF ou um vídeo curto.' : 'Choose a GIF or short video.'}</p>
            <Button onClick={() => { chooseAttachment('gif'); setPicker(false); }}>
              {pt ? 'Carregar GIF ou vídeo' : 'Upload GIF or video'}
            </Button>
          </div>
          : <EmojiPicker disabled={busy || kind === 'sticker' || kind === 'contacts'} onClose={closePicker}
            onPick={(value, { keyboard, trusted }) => {
              compactEditor.current?.insert(value, trusted, !keyboard);
              if (keyboard) closePicker();
            }}/>}
      </div>}
    </ComposerPickerPopover>;
    const entry = <ComposerEditor key={edit ? `edit:${edit.messageId}` : key} handleRef={compactEditor}
      label={edit ? 'Message' : kind === 'poll' ? 'Poll question' : kind === 'sticker-pack' ? 'Sticker pack name' : 'Message'}
      placeholder={edit ? 'Type a message' : kind === 'poll' ? 'Ask a question' : kind === 'sticker' ? 'Sticker selected'
        : kind === 'sticker-pack' ? 'Sticker pack name' : kind === 'event' ? 'Event title' : 'Type a message'}
      disabled={edit ? Boolean(editingDraft?.saving) : busy || recording || kind === 'sticker' || kind === 'contacts'}
      formattable={Boolean(edit) || formattable} sendOnEnter={Boolean(edit) || kind === 'text'} members={formattable ? members : undefined}
      loadQuickReplies={!edit && kind === 'text' && capability?.quickReplies ? loadQuickReplies : undefined}
      value={edit ? editValue : composerValue}
      onChange={edit ? value => setEditDraft({ target: edit, value, ...(editingDraft?.error ? { error: editingDraft.error } : {}) }) : changeComposer}
      onEditLast={edit ? undefined : editLast}
      onSend={() => { if (edit) void saveEdit(); else if (!sendDisabled) void submit(); }}/>;
    const optionsMenu = <Popover trigger="click" placement="topRight" content={
      <Space direction="vertical" style={{ maxWidth: 320 }}>
        {formattable && !recording && <ComposerFormatBar disabled={busy} onFormat={(choice, trusted) => compactEditor.current?.format(choice, trusted)}/>}
        {members && <Checkbox checked={mentionAll} onChange={event => compactEditor.current?.mentionAll(event.target.checked, event.nativeEvent.isTrusted)}>
          {pt ? 'Mencionar todos' : 'Mention all'}
        </Checkbox>}
        {kind === 'media' && attachment?.mimeType.startsWith('video/') &&
          <Checkbox checked={gif} onChange={event => setGif(event.target.checked)}>Send as GIF</Checkbox>}
        {kind === 'media' && /^(image|video)\//.test(attachment?.mimeType ?? '') &&
          <Checkbox checked={viewOnce} onChange={event => setViewOnce(event.target.checked)}>View once</Checkbox>}
        {delivery.slice(0, 5).map(row => <span key={row.id}>{row.status}{row.lastError ? ` · ${row.lastError}` : ''}</span>)}
      </Space>
    }><Button variant="text" aria-label="Message options" icon={<ActionIcon name="overflow" />}/></Popover>;
    const voiceControl = kind === 'text' && !text.trim() && typeof MediaRecorder !== 'undefined'
      ? <Button className="composer-mic" variant="text" circular aria-label={micLabel} title={micLabel}
        icon={<Mic size={20}/>} disabled={!canRecord || props.presenceActive === false} onClick={record}/> : null;
    const send = <Button className="composer-send" variant="primary"
      circular aria-label={pt ? 'Enviar' : 'Send'} aria-keyshortcuts="Control+Enter"
      icon={<Send size={18}/>} busy={edit ? Boolean(editingDraft?.saving) : busy}
      disabled={edit ? Boolean(editingDraft?.saving) || !editValue.text.trim() : sendDisabled}
      onClick={() => void (edit ? saveEdit() : submit())} />;
    const editLabel = pt ? 'Editar mensagem' : 'Edit message';
    return <section className="message-composer compact-composer whatsapp-composer" aria-label="Message composer" onKeyDown={edit ? event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && savingEdit.current !== edit) {
        event.preventDefault();
        event.stopPropagation();
        finishEdit();
      }
    } : undefined}>
      {edit ? <>
        {editingDraft?.error && <Alert withIcon tone="error" title={editingDraft.error}/>}
        <aside className="composer-reply" aria-label={editLabel}>
          <Pencil className="composer-reply-icon" size={16} aria-hidden />
          <div><strong>{editLabel}</strong><span><WhatsAppText inline links={false} text={edit.text}/></span></div>
          <Button variant="text" aria-label={pt ? 'Cancelar edição' : 'Cancel edit'} icon={<X size={16}/>}
            disabled={Boolean(editingDraft?.saving)} onClick={finishEdit}/>
        </aside>
      </> : <>
      {fileDrop && <div className="composer-drop-overlay" role="status"><Upload size={24} aria-hidden="true"/>
        {pt ? 'Larga aqui um ficheiro para o anexar' : 'Drop a file to attach it'}
      </div>}
      {capabilityAlert}
      {failureAlert}
      {voiceNotice}
      {!props.trackSend && !failure && delivery[0]?.status === 'FAILED' && delivery[0].lastError &&
        <Alert withIcon tone="error" title={delivery[0].lastError} />}
      {capability&&!capability.canSend&&<Alert withIcon tone="warning" title="This account cannot send to this conversation."/>}
      {stickerPreview || (kind !== 'text' && <div className="composer-content-editor">
        <div className="composer-content-heading">
          <Tag closable onClose={clearAttachment}>{kind === 'contacts' && pt ? 'Contactos' : LABELS[kind]}</Tag>
        </div>
        <div className="composer-content-fields">
          {packAttachments.map(item => <Tag key={item.id} closable
            onClose={() => setPackAttachments(current => current.filter(value => value.id !== item.id))}>{item.filename}</Tag>)}
          {fileKind && (attachment ? <Tag closable onClose={() => setAttachment(null)}>{attachment.filename}</Tag>
            : <Button onClick={() => chooseAttachment(kind)}>Choose file</Button>)}
          {kind === 'event' && availableTools.filter(tool => tool.placement === 'event').map(tool =>
            <Button className="plugin-frame plugin-tool-button" key={identifyTool(tool)} onClick={() => setPluginToolKey(identifyTool(tool))}>
              {tool.label}<PluginAttribution name={tool.pluginName} /></Button>)}
          {kind === 'poll' && pollTool && props.panelHost && <>
            <Button className="plugin-frame plugin-tool-button" onClick={() => setManaged(true)}>
              Managed poll<PluginAttribution name={pollTool.pluginName} /></Button>
            <DialogPanel open={managed} title={pollTool.title} unmountOnClose onDismiss={() => setManaged(false)}>
              <InlinePanel host={props.panelHost} slot={pollTool} />
            </DialogPanel></>}
          {kind === 'poll' && pollFields}
          {eventFields}
          {kind === 'location' && <Space wrap>
            <InputNumber aria-label="Latitude" placeholder="Latitude" min={-90} max={90} value={latitude} onChange={setLatitude}/>
            <InputNumber aria-label="Longitude" placeholder="Longitude" min={-180} max={180} value={longitude} onChange={setLongitude}/>
          </Space>}
          {contactPreview}
        </div>
      </div>)}
      {pickFiles}
      {cameraDialog}
      {contactPicker}
      {stickerDialog}
      {pluginPanel}
      <ConfirmationDialog confirm={{ label: "Replace draft", onPress: () => { if (pluginTool && replacement?.toolKey === pluginToolKey) useDraft(replacement.draft); } }} title="Replace the current draft?" open={Boolean(pluginTool && replacement?.toolKey === pluginToolKey)} onDismiss={() => setReplacement(null)}>
        <p>The prepared draft will replace the text, reply and attachments in the message box.</p>
      </ConfirmationDialog>
      <div className="composer-controls">
        {props.senderControl}
        {props.senderReason && <span className="sender-reason" role="status">{props.senderReason}</span>}
        <div className="composer-secondary-actions">{optionsMenu}</div>
      </div>
      {replyPreview}
      {previewCard}
      </>}
      <div className="whatsapp-composer-bar">
        {!edit && attachments}<div className="composer-entry">{entry}{!edit && emoji}</div>
        {edit ? send : voiceControl ?? send}
      </div>
    </section>;
  }
  if (recorderBar) return <Card className="message-composer" title={`Message ${props.label ?? props.chatId}`}>{recorderBar}</Card>;
  return <Card className="message-composer" title={`Message ${props.label ?? props.chatId}`}>
    <Space direction="vertical" className="full-width" size="middle">
      <BodyText type="secondary">Send as the selected WhatsApp account.</BodyText>
      <NativeActionsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} onQueued={()=>props.onQueued?.()}
        attachments={{ items: capability?.attachmentControls ?? [], choose: chooseAttachment, disabled: busy }}/>
      {pickFiles}
      {cameraDialog}
      {contactPicker}
      {stickerDialog}
      {capabilityAlert}
      {failureAlert}
      {voiceNotice}
      {capability && !capability.canSend ? <Alert withIcon tone="warning" title="This account cannot send to this conversation." /> : null}
      {formattable ? <ComposerFormatBar onFormat={format}/> : null}
      {previewCard}
      {kind !== 'sticker' && kind !== 'contacts' ? <TextArea ref={textArea} onKeyDown={composerKeyDown} aria-label={kind === 'poll' ? 'Poll question' : kind === 'sticker-pack' ? 'Sticker pack name' : 'Message'} placeholder={kind === 'sticker-pack' ? 'Sticker pack name' : kind === 'poll' ? 'Ask a question' : kind === 'location' ? 'Location name' : 'Write a message or caption'} autoSize={{minRows:2,maxRows:8}} value={text} onChange={event => updateText(event.target.value, event.nativeEvent.isTrusted)} /> : null}
      {fileKind ? <Space wrap>{packAttachments.map(item=><Tag key={item.id} closable onClose={()=>setPackAttachments(current=>current.filter(value=>value.id!==item.id))}>{item.filename}</Tag>)}<Button icon={<Upload size={16} />} busy={busy} onClick={() => chooseAttachment(kind)}>Attach file</Button>{attachment ? <Tag closable onClose={() => setAttachment(null)}>{attachment.filename} · {Math.ceil(attachment.sizeBytes/1024)} KiB</Tag> : null}</Space> : null}
      {kind === 'media' && attachment ? <Space wrap>{attachment.mimeType.startsWith('video/') ? <Checkbox checked={gif} onChange={event=>setGif(event.target.checked)}>Send as GIF</Checkbox> : null}{attachment.mimeType === 'audio/ogg' ? <Checkbox checked={voice} onChange={event => setVoice(event.target.checked)}>Voice note (OGG/Opus)</Checkbox> : null}{/^(image|video)\//.test(attachment.mimeType) ? <Checkbox checked={viewOnce} onChange={event => setViewOnce(event.target.checked)}>View once</Checkbox> : null}</Space> : null}
      {kind === 'poll' && pollFields}
      {contactPreview}
      {eventFields}
      {kind === 'location' ? <Space wrap><Field label="Latitude"><InputNumber aria-label="Latitude" min={-90} max={90} value={latitude} onChange={setLatitude} /></Field><Field label="Longitude"><InputNumber aria-label="Longitude" min={-180} max={180} value={longitude} onChange={setLongitude} /></Field></Space> : null}
      <Accordion flat size="small" sections={[{key:'options',label:replyTo ? 'Reply and message options · reply selected' : 'Attachments, replies and message options',children:<Space direction="vertical" className="full-width">
      <ComboBox aria-label="Reply to message" searchable searchField="label" clearable placeholder="Reply to a message (optional)" options={messageOptions} value={replyTo} onChange={setReplyTo} style={{width:'100%'}} />
      <ComboBox aria-label="Message type" value={kind} onChange={value => {
        if (value === 'contacts') { setContactPickerKey(key); return; }
        setKind(value);setAttachment(null);setPackAttachments([]);setOptions([]);setVoice(false);setViewOnce(false);setGif(false);
      }} options={(capability?.messageKinds ?? ['text']).map(value => ({value,label:LABELS[value] ?? value}))} style={{minWidth:220}} />
      {kind === 'text' && capability?.mentionOptions?.length ? <><StringListInput value={mentions} options={capability.mentionOptions} optionsOnly placeholder="Mention group members" onChange={next=>{const added=next.filter(id=>!mentions.includes(id));setMentions(next);if(added.length)updateText(`${text}${text ? ' ' : ''}${added.map(id=>`@${id.split('@')[0]}`).join(' ')}`);}}/><Checkbox checked={mentionAll} onChange={({ target: { checked } }) => setComposerValue(current => ({ ...current, mentionAll: checked }))}>Mention all group members</Checkbox></> : null}
      </Space>}]} />
      <Space wrap>{typeof MediaRecorder !== 'undefined' ? <Button icon={<Mic size={16}/>} disabled={!canRecord} onClick={record}>{micLabel}</Button> : null}<Button className="composer-send" variant="primary" icon={<Send size={16} />} busy={busy} disabled={sendDisabled} onClick={() => void submit()}>Send</Button></Space>
      {delivery.length ? <section aria-label="Recent message delivery">{delivery.slice(0,5).map(row => <div key={row.id}><Tag color={row.status === 'FAILED' ? 'red' : row.status === 'SENT' ? 'green' : 'blue'}>{row.status === 'SENT' ? 'Accepted by WhatsApp' : row.status === 'FAILED' ? 'Send failed · inspect before retrying' : 'Queued / sending'}</Tag>{row.lastError ? <BodyText type="danger">{row.lastError}</BodyText> : null}</div>)}</section> : null}
    </Space>
  </Card>;
}
