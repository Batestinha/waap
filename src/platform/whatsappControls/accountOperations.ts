import { z } from 'zod';

const channelId = z.string().regex(/^\d+@newsletter$/);
const contactId = z.string().regex(/^\d+@(?:c\.us|lid)$/);
const handle = z
  .string()
  .regex(/^[A-Za-z0-9._]{3,35}$/)
  .regex(/[a-z]/i);
const durations = [0, 86400, 604800, 7776000] as const;
export const privacyChoices = {
  readreceipts: ['all', 'none'],
  last: ['all', 'contacts', 'none'],
  profile: ['all', 'contacts', 'none'],
  status: ['all', 'contacts', 'none'],
  groupadd: ['all', 'contacts'],
  online: ['all', 'match_last_seen'],
  calladd: ['all', 'known'],
  messages: ['all', 'contacts']
} as const;

export const nativeAccountOperation = z
  .discriminatedUnion('kind', [
    z.object({kind:z.literal('account.type')}).strict(),
    z.object({ kind: z.literal('privacy.read') }).strict(),
    z
      .object({
        kind: z.literal('privacy.set'),
        field: z.enum([
          'readreceipts',
          'last',
          'profile',
          'status',
          'groupadd',
          'online',
          'calladd',
          'messages'
        ]),
        value: z.string().min(1).max(32)
      })
      .strict(),
    z.object({ kind: z.literal('timer.read') }).strict(),
    z
      .object({
        kind: z.literal('timer.set'),
        seconds: z
          .number()
          .int()
          .refine((n) => durations.some((value) => value === n))
      })
      .strict(),
    z.object({ kind: z.literal('qr.read') }).strict(),
    z.object({ kind: z.literal('qr.rotate') }).strict(),
    z
      .object({
        kind: z.literal('qr.resolve'),
        code: z.string().regex(/^(?:https:\/\/(?:wa\.me|api\.whatsapp\.com)\/qr\/)?[a-zA-Z0-9_-]{1,128}$/)
      })
      .strict(),
    z
      .object({
        kind: z.literal('about.set'),
        text: z.string().trim().min(1).max(139),
        emoji: z.string().trim().min(1).max(32),
        seconds: z.number().int().min(1).max(2592000)
      })
      .strict(),
    z.object({ kind: z.literal('about.clear') }).strict(),
    z.object({ kind: z.literal('about.read') }).strict(),
    z.object({ kind: z.literal('username.read') }).strict(),
    z.object({ kind: z.literal('username.check'), username: handle }).strict(),
    z
      .object({
        kind: z.literal('username.resolve'),
        username: handle,
        key: z
          .string()
          .regex(/^\d{4}$/)
          .optional()
      })
      .strict(),
    z.object({ kind: z.literal('username.claim'), username: handle }).strict(),
    z.object({ kind: z.literal('username.release') }).strict(),
    z.object({ kind: z.literal('status.audience.inspect') }).strict(),
    z.object({ kind: z.literal('status.audience.saved') }).strict(),
    z
      .object({
        kind: z.literal('status.audience.set'),
        mode: z.enum(['contact', 'allow-list', 'deny-list']),
        contacts: z.array(contactId).max(256)
      })
      .strict(),
    z.object({ kind: z.literal('about.legacySet'), text: z.string().trim().min(1).max(139) }).strict(),
    z.object({ kind: z.literal('channel.delete'), channel: channelId }).strict(),
    z
      .object({
        kind: z.enum(['channel.inviteAdmin', 'channel.revokeAdminInvite', 'channel.demoteAdmin']),
        channel: channelId,
        contact: contactId
      })
      .strict(),
    z.object({ kind: z.literal('channel.list') }).strict(),
    z
      .object({
        kind: z.literal('channel.create'),
        name: z.string().trim().min(1).max(100),
        description: z.string().max(2048).default('')
      })
      .strict(),
    z.object({ kind: z.literal('channel.info'), channel: z.string().regex(/^\d+@newsletter$/) }).strict(),
    z.object({ kind: z.literal('channel.follow'), channel: z.string().regex(/^\d+@newsletter$/) }).strict(),
    z.object({ kind: z.literal('channel.unfollow'), channel: z.string().regex(/^\d+@newsletter$/) }).strict(),
    z
      .object({
        kind: z.literal('channel.post'),
        channel: z.string().regex(/^\d+@newsletter$/),
        text: z.string().trim().min(1).max(4096)
      })
      .strict(),
    z
      .object({
        kind: z.literal('channel.edit'),
        channel: z.string().regex(/^\d+@newsletter$/),
        postId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        text: z.string().trim().min(1).max(4096)
      })
      .strict(),
    z
      .object({
        kind: z.literal('channel.deletePost'),
        channel: z.string().regex(/^\d+@newsletter$/),
        postId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
      })
      .strict(),
    z
      .object({
        kind: z.literal('channel.react'),
        channel: z.string().regex(/^\d+@newsletter$/),
        serverId: z.number().int().positive().max(2147483647),
        reaction: z.string().max(32)
      })
      .strict()
  ])
  .superRefine((op, ctx) => {
    if (
      op.kind === 'status.audience.set' &&
      (op.mode === 'contact'
        ? op.contacts.length !== 0
        : op.contacts.length === 0 || new Set(op.contacts).size !== op.contacts.length)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contacts'],
        message: 'Choose distinct contacts for a list, or an empty list for all contacts.'
      });
    }
    if (op.kind === 'privacy.set' && !privacyChoices[op.field].some((v) => v === op.value)) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'Unsupported value for this privacy field.' });
    }
  });

export type NativeAccountOperation = z.infer<typeof nativeAccountOperation>;
export const isWebNativeAccountOperation = (op: NativeAccountOperation) =>
  [
    'about.legacySet',
    'status.audience.saved',
    'status.audience.set',
    'channel.delete',
    'channel.inviteAdmin',
    'channel.revokeAdminInvite',
    'channel.demoteAdmin'
  ].includes(op.kind);
export const nativeAccountReadOperations = new Set<NativeAccountOperation['kind']>([
  'status.audience.saved',
  'timer.read',
  'username.check',
  'username.resolve',
  'privacy.read',
  'qr.read',
  'qr.resolve',
  'about.read',
  'username.read',
  'status.audience.inspect',
  'channel.info',
  'channel.list'
]);
