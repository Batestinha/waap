import { useComposerPresence } from './composerPresence';
import { ComposerEditor, ComposerFormatBar, type ComposerEditorHandle } from './ComposerEditor';
import { mentionedWids, restoreMentionTokens, type ComposerValue } from './composerDocument';
import { useComposerFiles } from './composerFiles';
import { ComposerMediaTray } from './ComposerMediaTray';
import { ComposerCamera } from './ComposerCamera';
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
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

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
import { prepareVoiceSend } from './voiceMessages';

interface Attachment {id:string;filename:string;mimeType:string;sizeBytes:number}
interface Delivery {id:string;status:string;lastError:string|null;providerMessageId:string|null}
const LABELS:Record<string,string> = {text:'Text',media:'Photo, video or audio',document:'Document',sticker:'Sticker', 'sticker-pack':'Sticker pack',poll:'Poll',event:'Event',location:'Location',contacts:'Contact cards'};

import { NativeActionsPanel } from './NativeActionsPanel';
import { PluginComposerTool } from './PluginComposerTool';
import type { ChatSurfaceComposerTool, ComposerDraft } from '../../../../chatSurfacesContract';
import type { OperatorComposerDraft, StoredComposerDraft } from '../../../../operatorComposerDrafts';
import { messagePreviewUrls, parsePreviewUrl } from '../../../../../whatsappControls/messagePreviewUrl';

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

export function MessageComposer(props:{runtimeBindingId:string;chatId:string;label?:string; presenceActive?: boolean; chatSurface?: RefObject<HTMLElement | null>; onQueued?:()=>void;compact?:boolean;panelHost?:PanelHost;reply?:ReplySelection|null;onReplyConsumed?:()=>void;edit?:EditSelection|null;onEditDone?:()=>void;loadLastEdit?:()=>Promise<MessageMenuAction['run'] | undefined>;sharedContact?:{name:string;phone:string}|undefined;onSharedContactConsumed?:()=>void;pluginTools?:ChatSurfaceComposerTool[];senderName?:string;senderControl?:ReactNode;senderReason?:string;onAuthLost?:()=>void}):ReactElement {
  const {toast} = useFeedback();
  const key = `${props.runtimeBindingId}:${props.chatId}`;
  const [eventStarts,setEventStarts]=useState('');
  const [eventEnds,setEventEnds]=useState('');
  const [eventLocation,setEventLocation]=useState('');
  const [eventDescription,setEventDescription]=useState('');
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
    pending?: StoredComposerDraft | undefined; timer?: number | undefined; flush: (keepalive?: boolean) => void } | null>(null);
  const [mentions,setMentions]=useState<string[]>([]);
  const [multipleAnswers,setMultipleAnswers]=useState(false);
  const [packAttachments,setPackAttachments]=useState<Attachment[]>([]);
  const [cardName,setCardName]=useState('');
  const [cardPhone,setCardPhone]=useState('');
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

  const draftSnapshot=useRef({kind,eventStarts,eventEnds,eventDescription,eventLocation,replyTo,replyContext,text,mentions: props.compact ? mentionedWids(mentionTokens) : mentions,mentionTokens: props.compact ? mentionTokens : undefined,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment,dismissedPreviews});
  const snapshotKey = useRef('');
  if (draftKey === key) {
    snapshotKey.current = key;
    draftSnapshot.current={kind,eventStarts,eventEnds,eventDescription,eventLocation,replyTo,replyContext,text,mentions: props.compact ? mentionedWids(mentionTokens) : mentions,mentionTokens: props.compact ? mentionTokens : undefined,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment,dismissedPreviews};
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
    setPicker(false);setEventStarts('');setEventEnds('');setEventDescription('');setEventLocation('');setLatitude(null);setLongitude(null);setMultipleAnswers(false);setPackAttachments([]);setMentions([]);setVoice(false);setViewOnce(false);setGif(false);setCardName('');setCardPhone('');setMessageOptions([]);setKind('text');setReplyTo(undefined);setReplyContext(null);setAttachment(null);setOptions([]);setFailure('');setCapability(null);setDelivery([]);request.current=null;
    setCameraKey(undefined);
    setTrayState({ key, draft: sessionDrafts.read<MediaTrayDraft>(trayDraftId) });
    const saved=sessionDrafts.read<typeof draftSnapshot.current>(key);
    const initial = saved
      ? { text: saved.text, tokens: saved.mentionTokens ?? restoreMentionTokens(saved.text, saved.mentions), mentionAll: saved.mentionAll }
      : { text: sessionDrafts.get(key), tokens: [], mentionAll: false };
    const dismissed = saved?.dismissedPreviews ?? noDismissedPreviews;
    setComposerValue(initial);
    setDraftKey(key);
    setDismissedPreviews(dismissed);
    setPreviewResult(null);
    if(saved){setEventStarts(saved.eventStarts??'');setEventEnds(saved.eventEnds??'');setEventDescription(saved.eventDescription??'');setEventLocation(saved.eventLocation??'');setReplyContext(saved.replyContext ?? null);setKind(saved.kind);setReplyTo(saved.replyTo);setMentions(saved.mentions);setMultipleAnswers(saved.multipleAnswers);setPackAttachments(saved.packAttachments);setOptions(saved.options);setLatitude(saved.latitude);setLongitude(saved.longitude);setVoice(saved.voice);setViewOnce(saved.viewOnce);setGif(saved.gif);setAttachment(saved.attachment);}
    activeKey.current = key;
    setRetrySend(false);
    setDelivery([]);
    const controller = new AbortController();
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    const generation = sessionDrafts.generation();
    const initialUpdatedAt = sessionDrafts.composerMark(key)?.updatedAt ?? 0;
    const local: NonNullable<typeof draftSession.current> = {
      key, generation, updatedAt: initialUpdatedAt,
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
          if (draftSession.current === local && local.updatedAt === pending.updatedAt &&
              local.baseline === JSON.stringify(pending.draft)) local.pending = pending;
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
        if (document.visibilityState === 'visible') void load();
      }, value.refreshIntervalMs);
    }, error => setCapabilityError(errorMessage(error)));
    void api<{items:unknown[]}>(withQueryParams('/api/v1/chat/archive/messages',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,pageSize:100}),{signal:controller.signal}).then(data => setMessageOptions(asArray(data.items).map(asRecord).map(row => ({value:stringValue(row.waMsgId),label:`${whatsAppPlainText(stringValue(row.bodyPreview,stringValue(row.messageType,'Message')))} · ${stringValue(row.timestamp)}`})))).catch(() => {});
    const load = () => api<Delivery[]>(withQueryParams('/api/v1/whatsapp/delivery',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId}),{signal:controller.signal}).then(rows => {if(!controller.signal.aborted)setDelivery(rows);}).catch(() => {});
    void load();
    return () => {
      window.removeEventListener('pagehide', flushOnHide);
      local.flush();
      if (snapshotKey.current === key) sessionDrafts.save(key, draftSnapshot.current, generation);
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
    setKind('contacts');
    setCardName(props.sharedContact.name);
    setCardPhone(props.sharedContact.phone);
    props.onSharedContactConsumed?.();
  }, [props.sharedContact, props.onSharedContactConsumed]);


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
  const record = () => {
    if (!capability?.canSend || busy || activeEdit.current || props.presenceActive === false) return;
    presence.stop();
    setPicker(false);
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    void voiceRecorder.start(prepareVoiceSend(target, quote, pt), replyTo);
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
    if(recording || busy || !capability?.canSend || (kind === 'poll' && !validPoll))return;
    setRetrySend(false);
    if(kind==='event'&&(!Number.isFinite(Date.parse(eventStarts))||Boolean(eventEnds&&(!Number.isFinite(Date.parse(eventEnds))||Date.parse(eventEnds)<=Date.parse(eventStarts))))){setFailure('Choose valid event start and end times.');return;}
    if (replyTo && (kind === 'poll' || kind === 'event')) {
      setFailure('Remove the quote or choose a message type that supports replies.');
      return;
    }
    const wids = props.compact ? mentionedWids(mentionTokens) : mentions;
    const caption = kind !== 'sticker' && text ? { caption: text,
      ...(props.compact && text.trim() && (wids.length || mentionAll) ? { mentionedWids: wids, mentionAll } : {}) } : {};
    const message = kind === 'text' ? {kind,text,mentionedWids:wids,mentionAll,...(linkPreview ? { urlPreview: linkPreview } : {})} : ['media','document','sticker'].includes(kind) ? {kind,attachmentId:attachment?.id,voice,viewOnce,gif,...caption}
      : kind === 'sticker-pack' ? {kind,name:text,attachmentIds:packAttachments.map(item=>item.id)} : kind === 'poll' ? {kind,question:text,options:pollOptions,allowMultipleAnswers:multipleAnswers} : kind === 'event' ? {kind,title:text,startsAt:new Date(eventStarts).toISOString(),...(eventEnds?{endsAt:new Date(eventEnds).toISOString()}:{}),description:eventDescription,location:eventLocation,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone} : kind === 'location' ? {kind,latitude,longitude,name:text} : {kind,vcards:options};
    const content = replyTo ? { ...message, quotedMessageId: replyTo,
      ...(replyContext && replyContext.sourceChatId !== props.chatId ? { quotedChatId: replyContext.sourceChatId } : {}) } : message;
    const fingerprint=JSON.stringify({key,content});
    if(request.current?.body !== fingerprint)request.current={body:fingerprint,id:crypto.randomUUID()};
    const local = draftSession.current;
    const draftUpdatedAt = local?.updatedAt || undefined;
    const target = { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId };
    presence.stop();
    setBusy(true);setFailure('');
    try {
      const result = await api<{ draftCleanupFailed?: boolean }>('/api/v1/whatsapp/messages', {
        method: 'POST', bodyJson: { ...target, requestId: request.current.id, content, draftUpdatedAt }
      });
      if (result?.draftCleanupFailed && draftUpdatedAt !== undefined && local?.generation === sessionDrafts.generation()) {
        // The sent draft's timestamp lets the retry clear that version without overwriting a newer edit.
        void api(draftPath, { method: 'PUT', keepalive: true,
          bodyJson: { ...target, updatedAt: draftUpdatedAt, draft: null } }).catch(() => {});
      }
      if (local && local.generation === sessionDrafts.generation() && (local.updatedAt || undefined) === draftUpdatedAt &&
          (sessionDrafts.composerMark(startedKey)?.updatedAt ?? 0) <= local.updatedAt) {
        window.clearTimeout(local.timer);
        local.pending = undefined;
        local.baseline = 'null';
        sessionDrafts.save(startedKey, undefined, local.generation);
        sessionDrafts.set(startedKey, '');
        sessionDrafts.markComposer(startedKey, '', local.updatedAt);
      }
      if(activeKey.current === startedKey){
        if ((local?.updatedAt || undefined) === draftUpdatedAt) {
          updateText({ text: '', tokens: [], mentionAll: false });setKind('text');setEventStarts('');setEventEnds('');setEventDescription('');setEventLocation('');setReplyTo(undefined);setReplyContext(null);setAttachment(null);setPackAttachments([]);setMentions([]);setVoice(false);setViewOnce(false);setGif(false);setOptions([]);setDismissedPreviews(noDismissedPreviews);setPreviewResult(null);
        }
        request.current=null;props.onQueued?.();toast.success('Message queued. Delivery status appears below.');
      }
    } catch(error) {if(activeKey.current === startedKey){setFailure(errorMessage(error));setRetrySend(true);}} finally {setBusy(false);}
  };
  const capabilityAlert = capabilityError && <Alert withIcon tone="warning"
    title={`Could not load sending options. ${capabilityError}`}
    action={<Button size="small" onClick={() => retryCapabilities.current()}>Retry</Button>} />;
  const fileKind=['media','document','sticker','sticker-pack'].includes(kind);
  const sendDisabled = busy || recording || !capability?.canSend ||
    (fileKind && (kind === 'sticker-pack' ? !packAttachments.length || !text.trim() : !attachment)) ||
    (kind === 'text' && !text.trim()) || (kind === 'poll' && !validPoll) ||
    (kind === 'event' && (!text.trim() || !eventStarts || Boolean(eventEnds && new Date(eventEnds) <= new Date(eventStarts)))) ||
    (kind === 'contacts' && !options.length) || (kind === 'location' && (latitude === null || longitude === null));
  const composerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (formatShortcut(event) || event.nativeEvent.isComposing || event.key !== 'Enter' || event.repeat) return;
    if (!((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey ||
      props.compact && kind === 'text' && !event.altKey && !event.shiftKey)) return;
    event.preventDefault();
    if (!sendDisabled) void submit();
  };
  const chooseAttachment = (type: string) => {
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
    if (type === 'audio' || type === 'sticker' || type === 'sticker-pack') {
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
    try{const item=await api<Attachment>(`/api/v1/whatsapp/stickers/favorites/${encodeURIComponent(id)}/attachment`,{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId}});if(activeKey.current===startedKey){setKind('sticker');setAttachment(item);setPicker(false);}}
    finally{setBusy(false);}
  };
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
        onChange={setTray} onAdd={addFiles} onQueued={() => props.onQueued?.()}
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
        {pickerTab === 'stickers' ? <FavoriteStickerPicker runtimeBindingId={props.runtimeBindingId} onPick={favorite}/>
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
    const entry = <ComposerEditor key={edit ? `edit:${edit.messageId}` : 'draft'} handleRef={compactEditor}
      label={edit ? 'Message' : kind === 'poll' ? 'Poll question' : kind === 'sticker-pack' ? 'Sticker pack name' : 'Message'}
      placeholder={edit ? 'Type a message' : kind === 'poll' ? 'Ask a question' : kind === 'sticker' ? 'Sticker selected'
        : kind === 'sticker-pack' ? 'Sticker pack name' : kind === 'event' ? 'Event title' : 'Type a message'}
      disabled={edit ? Boolean(editingDraft?.saving) : busy || recording || kind === 'sticker' || kind === 'contacts'}
      formattable={Boolean(edit) || formattable} sendOnEnter={Boolean(edit) || kind === 'text'} members={formattable ? members : undefined}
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
      circular aria-label="Send" aria-keyshortcuts="Control+Enter"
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
      {!failure && delivery[0]?.status === 'FAILED' && delivery[0].lastError &&
        <Alert withIcon tone="error" title={delivery[0].lastError} />}
      {capability&&!capability.canSend&&<Alert withIcon tone="warning" title="This account cannot send to this conversation."/>}
      {kind!=='text'&&<div className="composer-content-editor"><Tag closable onClose={()=>{setKind('text');setAttachment(null);setPackAttachments([]);}}>{LABELS[kind]}</Tag>
        {packAttachments.map(item=><Tag key={item.id} closable onClose={()=>setPackAttachments(current=>current.filter(value=>value.id!==item.id))}>{item.filename}</Tag>)}
        {fileKind&&(attachment?<Tag closable onClose={()=>setAttachment(null)}>{attachment.filename}</Tag>:<Button onClick={() => chooseAttachment(fileChoice.current ?? kind)}>Choose file</Button>)}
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
        {kind==='event'&&<Space direction="vertical" className="full-width"><label>Starts ({Intl.DateTimeFormat().resolvedOptions().timeZone})<Input type="datetime-local" aria-label="Event start" value={eventStarts} onChange={event=>setEventStarts(event.target.value)}/></label><label>Ends (optional)<Input type="datetime-local" aria-label="Event end" value={eventEnds} onChange={event=>setEventEnds(event.target.value)}/></label><Input aria-label="Event location" placeholder="Location (optional)" value={eventLocation} onChange={event=>setEventLocation(event.target.value)}/><TextArea aria-label="Event description" placeholder="Description (optional)" value={eventDescription} onChange={event=>setEventDescription(event.target.value)}/></Space>}
        {kind==='location'&&<Space wrap><InputNumber aria-label="Latitude" placeholder="Latitude" min={-90} max={90} value={latitude} onChange={setLatitude}/><InputNumber aria-label="Longitude" placeholder="Longitude" min={-180} max={180} value={longitude} onChange={setLongitude}/></Space>}
        {kind==='contacts'&&<Space wrap><Input aria-label="Contact name" placeholder="Contact name" value={cardName} onChange={event=>setCardName(event.target.value)}/><Input aria-label="Contact number" placeholder="Number" value={cardPhone} onChange={event=>setCardPhone(event.target.value)}/><Button disabled={!cardName.trim()||!cardPhone.replace(/\D/g,'')} onClick={()=>{setOptions(old=>[...old,`BEGIN:VCARD\nVERSION:3.0\nFN:${cardName.replace(/[\r\n;:\\]/g,' ')}\nTEL;TYPE=CELL:+${cardPhone.replace(/\D/g,'')}\nEND:VCARD`]);setCardName('');setCardPhone('');}}>Add contact</Button>{options.map((card,index)=><Tag closable key={index} onClose={()=>setOptions(old=>old.filter((_,i)=>i!==index))}>{card.split('\n').find(line=>line.startsWith('FN:'))?.slice(3)??'Contact'}</Tag>)}</Space>}
      </div>}
      {pickFiles}
      {cameraDialog}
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
      {kind === 'contacts' ? <Space direction="vertical" className="full-width"><Input aria-label="Contact card name" placeholder="Contact name" value={cardName} onChange={event=>setCardName(event.target.value)}/><Input aria-label="Contact card number" placeholder="Number with country code" value={cardPhone} onChange={event=>setCardPhone(event.target.value)}/><Button disabled={!cardName.trim() || !cardPhone.replace(/\D/g,'')} onClick={()=>{setOptions(current=>[...current,`BEGIN:VCARD\nVERSION:3.0\nFN:${cardName.replace(/[\r\n;:\\]/g,' ')}\nTEL;TYPE=CELL:+${cardPhone.replace(/\D/g,'')}\nEND:VCARD`]);setCardName('');setCardPhone('');}}>Add contact card</Button>{options.map((card,index)=><Tag key={index} closable onClose={()=>setOptions(current=>current.filter((_,at)=>at!==index))}>{card.split('\n').find(line=>line.startsWith('FN:'))?.slice(3) ?? 'Contact'}</Tag>)}</Space> : null}
      {kind === 'location' ? <Space wrap><Field label="Latitude"><InputNumber aria-label="Latitude" min={-90} max={90} value={latitude} onChange={setLatitude} /></Field><Field label="Longitude"><InputNumber aria-label="Longitude" min={-180} max={180} value={longitude} onChange={setLongitude} /></Field></Space> : null}
      <Accordion flat size="small" sections={[{key:'options',label:replyTo ? 'Reply and message options · reply selected' : 'Attachments, replies and message options',children:<Space direction="vertical" className="full-width">
      <ComboBox aria-label="Reply to message" searchable searchField="label" clearable placeholder="Reply to a message (optional)" options={messageOptions} value={replyTo} onChange={setReplyTo} style={{width:'100%'}} />
      <ComboBox aria-label="Message type" value={kind} onChange={value => {setKind(value);setAttachment(null);setPackAttachments([]);setOptions([]);setVoice(false);setViewOnce(false);setGif(false);}} options={(capability?.messageKinds ?? ['text']).map(value => ({value,label:LABELS[value] ?? value}))} style={{minWidth:220}} />
      {kind === 'text' && capability?.mentionOptions?.length ? <><StringListInput value={mentions} options={capability.mentionOptions} optionsOnly placeholder="Mention group members" onChange={next=>{const added=next.filter(id=>!mentions.includes(id));setMentions(next);if(added.length)updateText(`${text}${text ? ' ' : ''}${added.map(id=>`@${id.split('@')[0]}`).join(' ')}`);}}/><Checkbox checked={mentionAll} onChange={({ target: { checked } }) => setComposerValue(current => ({ ...current, mentionAll: checked }))}>Mention all group members</Checkbox></> : null}
      </Space>}]} />
      <Space wrap>{typeof MediaRecorder !== 'undefined' ? <Button icon={<Mic size={16}/>} disabled={!canRecord} onClick={record}>{micLabel}</Button> : null}<Button className="composer-send" variant="primary" icon={<Send size={16} />} busy={busy} disabled={!capability?.canSend || (fileKind && (kind === 'sticker-pack' ? !packAttachments.length : !attachment)) || (kind === 'text' && !text.trim())} onClick={() => void submit()}>Send</Button></Space>
      {delivery.length ? <section aria-label="Recent message delivery">{delivery.slice(0,5).map(row => <div key={row.id}><Tag color={row.status === 'FAILED' ? 'red' : row.status === 'SENT' ? 'green' : 'blue'}>{row.status === 'SENT' ? 'Accepted by WhatsApp' : row.status === 'FAILED' ? 'Send failed · inspect before retrying' : 'Queued / sending'}</Tag>{row.lastError ? <BodyText type="danger">{row.lastError}</BodyText> : null}</div>)}</section> : null}
    </Space>
  </Card>;
}
