import { z } from 'zod';
import { normalizedMessagePayloadSchema, type GroupCapabilities, type TransportAdapter, type TransportStatusSnapshot } from '../transport/transportTypes';
import type { ChatOperation } from '../../../packages/plugin-sdk/src/operator-whatsapp';
import { isTransportGroupNotFoundError, isTransportGroupNotMemberError } from '../transport/transportErrors';
import { messagePreviewLimits, messagePreviewUrls, parsePreviewUrl } from '../whatsappControls/messagePreviewUrl';

// Discovered community children need not include this account as a member.
// Absent/inaccessible groups can also retain local chats to clear or delete.
// Keep those account-local controls while denying all group permissions.
export async function operatorGroupCapabilities(transport: Pick<TransportAdapter, 'getGroupCapabilities'>, chatId: string): Promise<GroupCapabilities | null> {
  if (!chatId.endsWith('@g.us')) return null;
  try {
    return await transport.getGroupCapabilities(chatId);
  } catch (error) {
    if (!isTransportGroupNotFoundError(error) && !isTransportGroupNotMemberError(error)) throw error;
    return {
      botIsMember: false, botIsAdmin: false, botIsSuperAdmin: false,
      canSend: false, canChangeInfo: false, canAddMembers: false,
      canRemoveMembers: false, canPromoteDemote: false, canDeleteMessages: false,
      canApproveMembers: false, canManageInvite: false, canSetSubject: false,
      canSetDescription: false
    };
  }
}

export async function operateOperatorChat(
  transport: Pick<TransportAdapter, 'deleteChat' | 'operateChat' | 'voteInPoll'>,
  chatId: string,
  operation: ChatOperation,
  archivedPayload?: unknown
): Promise<unknown> {
  if (operation.kind === 'delete') return { completed: await transport.deleteChat(chatId) };
  if (operation.kind === 'message' && operation.action === 'vote' && transport.voteInPoll) {
    const payload = normalizedMessagePayloadSchema.safeParse(archivedPayload);
    if (payload.success && payload.data.kind !== 'poll') throw new Error('Select a poll message.');
    const poll = payload.success && payload.data.kind === 'poll' ? payload.data.poll : undefined;
    const options = operation.options ?? [];
    if (new Set(options).size !== options.length) throw new Error('Choose distinct poll options.');
    if (poll?.endsAt && new Date(poll.endsAt) <= new Date()) throw new Error('This poll is closed.');
    if (poll && options.some(name => !poll.options.some(option => option.name === name))) {
      throw new Error('Choose options offered by this poll.');
    }
    const maximum = poll?.selectableOptionsCount;
    if (maximum && options.length > maximum) throw new Error('Too many options selected for this poll.');
    // A single selection works on older archived polls without a recorded selection limit.
    if (maximum !== undefined || options.length <= 1) {
      if (await transport.voteInPoll(chatId, operation.messageId, options, maximum ?? 1)) return { completed: true };
    }
    if (!transport.operateChat) throw new Error('This account cannot vote in the selected poll with its available providers.');
  }
  if (!transport.operateChat) throw new Error('This account\'s WhatsApp session cannot run conversation operations.');
  return transport.operateChat(chatId, operation);
}

export const operatorChatIdSchema = z.string().trim().regex(/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid|g\.us)$/);
export const contactOperationSchema = z.discriminatedUnion('kind', [
  z.object({ kind:z.enum(['inspect','block','unblock','remove']) }).strict(),
  z.object({ kind:z.literal('business-catalog'), cursor:z.string().min(1).max(2048).optional() }).strict(),
  z.object({ kind:z.literal('save'), name:z.string().trim().min(1).max(200) }).strict(),
  z.object({
    kind: z.literal('edit-address-book'),
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().max(100).optional(),
    syncToAddressBook: z.boolean()
  }).strict()
]);
export const operatorGroupJoinSchema = z.object({runtimeBindingId:z.string().min(1),inviteLink:z.string().trim().regex(/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9_-]+$/),confirm:z.literal(true)}).strict();
export const chatOperationSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.enum(['inspect','inspect-settings','archive','unarchive','pin','unpin','read','unread','clear','delete','typing','recording','clear-presence','pinned-messages'])}).strict(),
  z.object({kind:z.literal('unmute')}).strict(),
  z.object({kind:z.literal('group-requests')}).strict(),
  z.object({kind:z.literal('past-members')}).strict(),
  z.object({kind:z.enum(['chat-favorites','chat-lists'])}).strict(),
  z.object({kind:z.literal('set-chat-favorite'),enabled:z.boolean()}).strict(),
  z.object({kind:z.literal('set-chat-list-member'),listId:z.string().min(1).max(64),enabled:z.boolean()}).strict(),
  z.object({kind:z.literal('create-chat-list'),name:z.string().trim().min(1).max(100)}).strict(),
  z.object({kind:z.literal('rename-chat-list'),listId:z.string().min(1).max(64),name:z.string().trim().min(1).max(100)}).strict(),
  z.object({kind:z.literal('delete-chat-list'),listId:z.string().min(1).max(64)}).strict(),
  z.object({kind:z.literal('join-subgroup'),groupId:operatorChatIdSchema}).strict(),
  z.object({kind:z.literal('subgroup-suggestions'),hintGroupId:operatorChatIdSchema}).strict(),
  z.object({kind:z.enum(['approve-subgroup-suggestion','reject-subgroup-suggestion']),hintGroupId:operatorChatIdSchema,
    groupId:operatorChatIdSchema,creatorId:operatorChatIdSchema}).strict(),
  z.object({kind:z.literal('suggest-existing-subgroup'),hintGroupId:operatorChatIdSchema,groupId:operatorChatIdSchema,hidden:z.boolean().optional()}).strict(),
  z.object({kind:z.literal('suggest-new-subgroup'),hintGroupId:operatorChatIdSchema,title:z.string().trim().min(1).max(100),hidden:z.boolean().optional()}).strict(),
  z.object({kind:z.enum(['approve-request','reject-request']),participantWid:operatorChatIdSchema}).strict(),
  z.object({kind:z.literal('mute'),until:z.number().int().positive().optional()}).strict(),
  z.object({kind:z.literal('direct-privacy'), enabled:z.boolean()}).strict(),
  z.object({kind:z.literal('disappearing'), durationSeconds:z.union([z.literal(0), z.literal(86400), z.literal(604800), z.literal(7776000)])}).strict(),
  z.object({kind:z.literal('labels'),labelIds:z.array(z.string().min(1)).max(100)}).strict(),
  z.object({kind:z.literal('message'),messageId:z.string().min(1),action:z.enum(['react','forward','star','unstar','keep','unkeep','info','reactions','delete-local','delete-everyone','edit','pin-message','unpin-message','favorite-sticker','unfavorite-sticker','vote','report-to-admins']),expectedState:z.string().max(200).nullable().optional(),text:z.string().max(65000).optional(),durationSeconds:z.number().int().positive().optional(),emoji:z.string().max(32).optional(),destinationChatId:operatorChatIdSchema.optional(),options:z.array(z.string().min(1).max(1000)).max(32).optional()}).strict()
]).superRefine((operation,ctx) => {
  if(operation.kind !== 'message') return;
  if(operation.action === 'edit' && !operation.text) ctx.addIssue({code:'custom',message:'Enter the new text.',path:['text']});
  if(operation.action === 'react' && operation.emoji === undefined) ctx.addIssue({code:'custom',message:'Choose a reaction.',path:['emoji']});
  if(operation.action === 'forward' && !operation.destinationChatId) ctx.addIssue({code:'custom',message:'Choose a destination.',path:['destinationChatId']});
  if(operation.action === 'vote' && operation.options === undefined) ctx.addIssue({code:'custom',message:'Provide the poll selections.',path:['options']});
});
import { nativeWebMessageSchema } from '../whatsappControls/nativeWebMessages';
import { formAnswersSchema } from '../whatsappControls/nativeContent';
import { nativePromptSchema } from '../whatsappControls/nativePrompts';

const operatorQuoteFields = {
  quotedMessageId: z.string().optional(),
  quotedChatId: operatorChatIdSchema.optional()
};
const operatorMentionFields = {
  mentionedWids: z.array(z.string().min(1)).max(1024).optional(),
  mentionAll: z.boolean().optional()
};
const operatorAlbumCaption = z.object({ caption: z.string().max(4000).optional(), ...operatorMentionFields })
  .strict()
  .refine(value => (value.mentionedWids === undefined && value.mentionAll === undefined) || Boolean(value.caption?.trim()),
    { path: ['caption'], message: 'Mentions require a media caption.' });
export const operatorUrlPreviewSchema = z.object({
  url: z.string().max(messagePreviewLimits.url).refine(value => Boolean(parsePreviewUrl(value))),
  title: z.string().min(1).max(messagePreviewLimits.title).refine(value => Buffer.byteLength(value) <= messagePreviewLimits.title),
  description: z.string().max(messagePreviewLimits.description).refine(value => Buffer.byteLength(value) <= messagePreviewLimits.description)
}).strict();

export const operatorContentSchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('album'),attachmentIds:z.array(z.string().uuid()).min(2).max(10).refine(ids=>new Set(ids).size===ids.length),
    itemCaptions:z.array(operatorAlbumCaption).min(2).max(10).optional(),...operatorQuoteFields}).strict(),
  z.object({kind:z.literal('native-web-message'),operation:nativeWebMessageSchema}).strict(),
  z.object({kind:z.literal('native-form-response'),parentMessageId:z.string().min(1).max(250),answers:formAnswersSchema}).strict(),
  z.object({kind:z.literal('native-prompt'),prompt:nativePromptSchema}).strict(),
  z.object({kind:z.literal('text'),text:z.string().min(1).max(65000),urlPreview:operatorUrlPreviewSchema.optional(),...operatorQuoteFields,...operatorMentionFields}).strict(),
  z.object({kind:z.enum(['media','document','sticker']),attachmentId:z.string().uuid(),voice:z.boolean().optional(),gif:z.boolean().optional(),viewOnce:z.boolean().optional(),caption:z.string().max(4000).optional(),...operatorQuoteFields,...operatorMentionFields}).strict(),
  z.object({kind:z.literal('sticker-pack'),attachmentIds:z.array(z.string().uuid()).min(1).max(60),name:z.string().trim().min(1).max(128),...operatorQuoteFields}).strict(),
  z.object({kind:z.literal('poll'),question:z.string().min(1).max(1000),options:z.array(z.string().min(1)).min(2).max(12),allowMultipleAnswers:z.boolean().optional()}).strict(),
  z.object({kind:z.literal('event'),title:z.string().trim().min(1).max(1000),description:z.string().max(5000).optional(),location:z.string().max(1000).optional(),startsAt:z.string().datetime(),endsAt:z.string().datetime().optional(),timezone:z.string().min(1).max(100),call:z.enum(['none','voice','video']).optional()}).strict(),
  z.object({kind:z.literal('location'),latitude:z.number().min(-90).max(90),longitude:z.number().min(-180).max(180),name:z.string().optional(),address:z.string().optional(),...operatorQuoteFields}).strict(),
  z.object({kind:z.literal('contacts'),vcards:z.array(z.string().min(1).max(32000)).min(1).max(20),...operatorQuoteFields}).strict()
]).refine(content => content.kind !== 'album' || !content.itemCaptions || content.itemCaptions.length === content.attachmentIds.length,
  { path: ['itemCaptions'], message: 'Provide one caption entry per album attachment.' })
.refine(content => !('attachmentId' in content) ||
  (content.mentionedWids === undefined && content.mentionAll === undefined) ||
  (content.kind !== 'sticker' && Boolean(content.caption?.trim())),
{ path: ['caption'], message: 'Mentions require a media or document caption.' })
.refine(content => !('attachmentId' in content) || content.kind === 'media' || (!content.voice && !content.viewOnce),
  { path: ['kind'], message: 'Voice and view once require a media message.' })
.refine(content => content.kind !== 'text' || !content.urlPreview || [...messagePreviewUrls(content.text)].includes(content.urlPreview.url),
  { path: ['urlPreview', 'url'], message: 'The preview URL must appear in the message.' });
export type OperatorContent = z.infer<typeof operatorContentSchema>;
export const draftUpdatedAtSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const operatorSendSchema = z.object({
  runtimeBindingId: z.string().min(1), chatId: operatorChatIdSchema, requestId: z.string().uuid(),
  content: operatorContentSchema, draftUpdatedAt: draftUpdatedAtSchema.optional(), retryFailedVoice: z.literal(true).optional(), retryFailedMedia: z.literal(true).optional()
}).strict().refine(body => !body.retryFailedVoice || (body.content.kind === 'media' && body.content.voice === true),
  { path: ['retryFailedVoice'], message: 'Only voice notes can be retried from the voice recorder.' })
  .refine(body => !body.retryFailedMedia || body.content.kind === 'album' || body.content.kind === 'document' ||
    (body.content.kind === 'media' && !body.content.voice),
  { path: ['retryFailedMedia'], message: 'Choose a photo, video or document to retry.' });
export const operatorTargetSchema = z.object({runtimeBindingId:z.string().min(1),chatId:operatorChatIdSchema});

export const operatorAttachmentControls = [
  { key: 'document', label: 'Document', messageKind: 'document' },
  { key: 'media', label: 'Photos & videos', messageKind: 'media' },
  { key: 'camera', label: 'Camera', messageKind: 'media' },
  { key: 'audio', label: 'Audio', messageKind: 'media' },
  { key: 'contacts', label: 'Contact', messageKind: 'contacts' },
  { key: 'poll', label: 'Poll', messageKind: 'poll' },
  { key: 'event', label: 'Event', messageKind: 'event' },
  { key: 'location', label: 'Location', messageKind: 'location' },
  { key: 'sticker', label: 'New sticker', messageKind: 'sticker' },
  { key: 'sticker-pack', label: 'Sticker pack', messageKind: 'sticker-pack' }
];

const string = {type:'string' as const};
const action = (id:string,label:string,description:string,fields:Record<string,unknown> = {},dangerous=false) => ({id,label,description,schema:{type:'object',properties:fields},dangerous});
export const operatorContactControls = [
  action('inspect','Contact information','Read the WhatsApp profile, address-book state and common groups.'),
  action('save','Save contact','Save or edit this account’s address-book name.',{name:{...string,label:'Contact name',required:true}}),
  action('block','Block contact','Block this contact on WhatsApp.',{},true),
  action('unblock','Unblock contact','Unblock this contact on WhatsApp.',{},true),
  action('remove','Remove saved contact','Remove the address-book entry. Conversation history and bot grants are retained.',{},true)
];
export const operatorGroupControls = [
  action('group-requests','Pending join requests','Read pending WhatsApp membership requests.'),
  action('approve-request','Approve join request','Approve this participant’s WhatsApp join request.',{participantWid:{...string,label:'Participant',required:true}}),
  action('reject-request','Reject join request','Reject this participant’s WhatsApp join request.',{participantWid:{...string,label:'Participant',required:true}},true)
];
export const operatorChatControls = [
  action('inspect','Conversation information','Read current WhatsApp chat settings.'),
  ...[['archive','Archive on WhatsApp'],['unarchive','Unarchive on WhatsApp'],['pin','Pin conversation'],['unpin','Unpin conversation'],['read','Mark read'],['unread','Mark unread'],['mute','Mute conversation'],['unmute','Unmute conversation'],['pinned-messages','Pinned messages']].map(([id,label]) => action(id!,label!,'Apply to this conversation in WhatsApp.')),
  {...action('labels','Conversation labels','Set WhatsApp Business label IDs.',{labelIds:{type:'array',items:string,label:'Labels'}}),requiredAccountFeature:'chatLabels',unavailableReason:'Requires a connected WhatsApp Business account.'},
  action('clear','Clear WhatsApp messages','Clear messages from this account’s WhatsApp conversation. Retained WAAP archive data is managed separately.',{},true),
  {...action('delete','Delete WhatsApp conversation','Delete this account’s WhatsApp conversation. This does not dismantle a group or purge the WAAP archive.',{},true),providerMethod:'deleteChat'},
  ...[['react','React to message'],['forward','Forward message'],['star','Star message'],['unstar','Unstar message'],['keep','Keep disappearing message'],['unkeep','Stop keeping message'],['info','Delivery information'],['reactions','Message reactions'],['delete-local','Delete message for this account'],['vote','Vote in poll'],['edit','Edit sent message'],['pin-message','Pin message'],['unpin-message','Unpin message'],['delete-everyone','Delete message for everyone'],['favorite-sticker','Favorite sticker'],['unfavorite-sticker','Remove favorite sticker']].map(([id,label]) => ({...action(`message:${id}`,label!,'Select a message from this conversation.',{messageId:{...string,label:'Message',required:true},...(id === 'edit' ? {text:{...string,label:'New text',required:true}} : {}),...(id === 'pin-message' ? {durationSeconds:{type:'number',label:'Pin duration in seconds',required:true}} : {}),...(id === 'react' ? {emoji:{...string,label:'Reaction'}} : {}),...(id === 'forward' ? {destinationChatId:{...string,label:'Destination chat',required:true}} : {}),...(id === 'vote' ? {options:{type:'array',items:string,label:'Poll choices'}} : {})},id === 'delete-local' || id === 'delete-everyone'),providerMethod:id === 'pin-message' ? 'pinMessage' : id === 'unpin-message' ? 'unpinMessage' : id === 'delete-everyone' ? 'deleteMessage' : id === 'edit' ? 'editMessage' : id === 'favorite-sticker' || id === 'unfavorite-sticker' ? 'setFavoriteStickers' : 'operateChat',operation:{kind:'message',action:id}}))
];

export function operatorChatControlsForStatus(status: TransportStatusSnapshot | undefined, supports: (method: string) => boolean) {
  return operatorChatControls.filter(control => !('providerMethod' in control) || supports(String(control.providerMethod)) ||
      (control.id === 'message:vote' && supports('voteInPoll')))
    .map(control => 'requiredAccountFeature' in control ? {
      ...control,
      availability: {
        enabled: status?.components.some(component => component.ready && component.accountFeatures?.[control.requiredAccountFeature] === true) ?? false,
        reason: control.unavailableReason
      }
    } : control);
}

export const composerPresenceKind = z.enum(['typing', 'recording', 'clear-presence']);
export const chatPresenceTarget = operatorTargetSchema.extend({ crewId: z.string().min(1) });
