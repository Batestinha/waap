import type { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { normalizeDeviceWid } from '../identity/identityAddressService';
import { parseSerializedWhatsAppMessageId } from '../transport/messageIds';
import { checkedFormAnswers, nativeContentSchema, type InlineForm } from './nativeContent';
import { encodeNativePrompt } from './nativePrompts';

export interface PreparedFormReply {
  kind: 'inline-form-response';
  parentId: string;
  participant: string;
  form: InlineForm;
  answers: Record<string, string | string[]>;
}

export function formSubmissionKey(binding: string, chat: string, id: string) {
  return (
    'console-form:' +
    createHash('sha256')
      .update(JSON.stringify([binding, chat, id]))
      .digest('hex')
  );
}

export async function readFormParent(
  db: PrismaClient,
  runtimeBindingId: string,
  chatId: string,
  parentMessageId: string
) {
  const parent = await db.waMessage.findFirst({
    where: { runtimeBindingId, chatId, waMsgId: parentMessageId, fromMe: false },
    select: {
      authorWid: true,
      searchDocument: { select: { nativeContentJson: true, redactedAt: true, expiresAt: true } }
    }
  });
  const doc = parent?.searchDocument;
  const parsed = nativeContentSchema.safeParse(doc?.nativeContentJson);
  const identity = parseSerializedWhatsAppMessageId(parentMessageId);
  const privateAddress = /^[0-9]+@(c\.us|s\.whatsapp\.net|lid)$/;
  // WhatsApp identifies the sending companion device on incoming private forms.
  const sender = normalizeDeviceWid(parent?.authorWid || chatId);
  if (
    !doc ||
    doc.redactedAt ||
    (doc.expiresAt && doc.expiresAt <= new Date()) ||
    !privateAddress.test(normalizeDeviceWid(chatId)) ||
    !privateAddress.test(sender) ||
    !parsed.success ||
    parsed.data.kind !== 'form-offer' ||
    identity?.fromMe
  )
    throw Object.assign(new Error('This incoming form is unavailable.'), { statusCode: 404 });
  return {
    form: parsed.data.prompt,
    parentId: identity?.stanzaId ?? parentMessageId,
    participant: sender.replace(/@c\.us$/, '@s.whatsapp.net')
  };
}

export async function existingFormReply(
  db: PrismaClient,
  runtimeBindingId: string,
  chatId: string,
  parentId: string
) {
  const response = await db.waMessageSearchDocument.findFirst({
    where: {
      runtimeBindingId,
      chatId,
      fromMe: true,
      redactedAt: null,
      AND: [
        { nativeContentJson: { path: ['kind'], equals: 'form-response' } },
        { nativeContentJson: { path: ['form'], equals: 'form_message' } },
        { nativeContentJson: { path: ['parentId'], equals: parentId } }
      ]
    },
    select: { nativeContentJson: true }
  });
  const content = nativeContentSchema.safeParse(response?.nativeContentJson);
  return content.success && content.data.kind === 'form-response' ? content.data.answers : undefined;
}

export type FormState = 'submitted' | 'queued' | 'failed';
export async function formStates(db: PrismaClient, runtimeBindingId: string, chatId: string, ids: string[]) {
  const states = new Map<string, FormState>();
  if (!ids.length) return states;
  const parents = ids.map((id) => ({ id, stanza: parseSerializedWhatsAppMessageId(id)?.stanzaId ?? id }));
  const keys = new Map(parents.map((p) => [formSubmissionKey(runtimeBindingId, chatId, p.stanza), p.id]));
  const [outbox, replies] = await Promise.all([
    db.outboxMessage.findMany({
      where: { runtimeBindingId, chatId, dedupeKey: { in: [...keys.keys()] } },
      select: { dedupeKey: true, status: true }
    }),
    db.waMessageSearchDocument.findMany({
      where: {
        runtimeBindingId,
        chatId,
        fromMe: true,
        AND: [
          { nativeContentJson: { path: ['kind'], equals: 'form-response' } },
          { nativeContentJson: { path: ['form'], equals: 'form_message' } }
        ],
        OR: parents.map((p) => ({ nativeContentJson: { path: ['parentId'], equals: p.stanza } }))
      },
      select: { nativeContentJson: true }
    })
  ]);
  for (const row of outbox)
    states.set(
      keys.get(row.dedupeKey)!,
      row.status === 'SENT' ? 'submitted' : row.status === 'FAILED' ? 'failed' : 'queued'
    );
  const sent = new Set(replies.map((row) => (row.nativeContentJson as { parentId: string }).parentId));
  for (const p of parents) if (sent.has(p.stanza)) states.set(p.id, 'submitted');
  return states;
}

export function encodeFormReply(reply: PreparedFormReply) {
  const offer = encodeNativePrompt(reply.form);
  const answers = checkedFormAnswers(reply.form, reply.answers);
  const text = reply.form.fields
    .map((field) => {
      const value = answers[field.id]!;
      return (
        field.label +
        ' — ' +
        (Array.isArray(value) ? value : [value])
          .map((id) => field.choices.find((c) => c.id === id)?.title ?? id)
          .join(', ')
      );
    })
    .join('\n');
  return {
    variant: 'inline_form_response',
    content: {
      body: { text },
      nativeFlowResponseMessage: { name: 'form_message', version: 3, paramsJSON: JSON.stringify(answers) },
      contextInfo: {
        stanzaID: reply.parentId,
        participant: reply.participant,
        quotedMessage: { interactiveMessage: offer.content }
      }
    }
  };
}
