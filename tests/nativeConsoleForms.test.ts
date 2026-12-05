import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { OutboxService } from '../src/platform/outbox/outboxService';
import { formStates, readFormParent } from '../src/platform/whatsappControls/formReply';
import { describe, expect, it } from 'vitest';
import {
  checkedFormAnswers,
  nativeContentSchema,
  type InlineForm
} from '../src/platform/whatsappControls/nativeContent';
import { encodeFormReply, formSubmissionKey } from '../src/platform/whatsappControls/formReply';
const form: InlineForm = {
  kind: 'inline-form',
  title: 'Cores',
  body: 'Escolhe',
  fields: [
    {
      id: 'cor',
      label: 'Cor',
      multiple: false,
      customAnswer: false,
      choices: [{ id: 'verde', title: 'Verde' }]
    }
  ]
};
describe('linked-account form submissions', () => {
  it('only accepts choices offered by this parent and normalizes multi-select order', () => {
    for (const answers of [{}, { cor: 'azul' }, { cor: ['verde'] }, { cor: 'verde', extra: 'x' }])
      expect(() => checkedFormAnswers(form, answers)).toThrow();
    const multi = {
      ...form,
      fields: [
        {
          ...form.fields[0]!,
          multiple: true,
          choices: [...form.fields[0]!.choices, { id: 'azul', title: 'Azul' }]
        }
      ]
    };
    expect(checkedFormAnswers(multi, { cor: ['verde', 'azul'] })).toEqual({ cor: ['azul', 'verde'] });
    expect(() => checkedFormAnswers(multi, { cor: ['verde', 'verde'] })).toThrow();
  });
  it('quotes the actual offered form and sends a WhatsApp native response', () => {
    expect(nativeContentSchema.parse({ kind: 'form-offer', prompt: form })).toMatchObject({ prompt: form });
    const { content } = encodeFormReply({
      kind: 'inline-form-response',
      parentId: 'abc',
      participant: '123456789@lid',
      form,
      answers: { cor: 'verde' }
    });
    expect(content.contextInfo).toMatchObject({
      stanzaID: 'abc',
      participant: '123456789@lid',
      quotedMessage: { interactiveMessage: { header: { title: 'Cores' } } }
    });
    expect(content.body.text).toBe('Cor — Verde');
    expect(JSON.parse(content.nativeFlowResponseMessage.paramsJSON)).toEqual({ cor: 'verde' });
    expect(formSubmissionKey('a', 'c', 'p')).not.toEqual(formSubmissionKey('b', 'c', 'p'));
  });
});

describe.skipIf(!process.env.WABP_NATIVE_TEST_DATABASE_URL)('durable incoming form', () => {
  it('scopes the archive parent and deduplicates concurrent operators across reloads', async () => {
    const db = new PrismaClient({ datasourceUrl: process.env.WABP_NATIVE_TEST_DATABASE_URL! });
    const id = randomUUID(),
      chat = '10000000001@lid',
      waMsgId = 'false_' + chat + '_stanza';
    try {
      await db.whatsAppAccount.create({ data: { id } });
      await db.whatsAppSession.create({ data: { id, whatsAppAccountId: id, localAuthPath: 'fixture' } });
      await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
      await db.waChat.create({ data: { runtimeBindingId: id, chatId: chat, context: 'PRIVATE' } });
      const parent = await db.waMessage.create({
        data: {
          runtimeBindingId: id,
          chatId: chat,
          waMsgId,
          fromMe: false,
          authorWid: '10000000001:12@lid',
          timestamp: new Date(),
          messageType: 'interactive'
        }
      });
      await db.waMessageSearchDocument.create({
        data: {
          waMessageId: parent.id,
          runtimeBindingId: id,
          chatId: chat,
          fromMe: false,
          timestamp: new Date(),
          messageType: 'interactive',
          bodyText: 'Escolhe',
          searchText: 'Escolhe',
          bodyLength: 7,
          nativeContentJson: { kind: 'form-offer', prompt: form }
        }
      });
      expect(await readFormParent(db, id, chat, waMsgId)).toMatchObject({ parentId: 'stanza', participant: chat });
      await db.waMessage.update({ where: { id: parent.id }, data: { authorWid: '10000000001:2@c.us' } });
      expect((await readFormParent(db, id, chat, waMsgId)).participant).toBe('10000000001@s.whatsapp.net');
      await expect(readFormParent(db, id, '10000000002@c.us', waMsgId)).rejects.toThrow();
      await expect(readFormParent(db, 'wrong', chat, waMsgId)).rejects.toThrow();
      const outbox = new OutboxService(db, undefined, id);
      const key = formSubmissionKey(id, chat, 'stanza');
      const send = (value: string) =>
        outbox.enqueue({
          dedupeKey: key,
          chatId: chat,
          deliveryClass: 'INTERACTIVE',
          payload: {
            kind: 'operator-message',
            content: { kind: 'native-form-response', parentMessageId: waMsgId, answers: { cor: value } },
            requestId: randomUUID(),
            operatorPrincipalId: randomUUID()
          }
        });
      const sent = await Promise.all([send('verde'), send('verde')]);
      expect(sent[0]).toBe(sent[1]);
      await expect(send('azul')).rejects.toMatchObject({ statusCode: 409 });
      expect((await formStates(db, id, chat, [waMsgId])).get(waMsgId)).toBe('queued');
      await db.outboxMessage.update({ where: { dedupeKey: key }, data: { status: 'SENT' } });
      expect((await formStates(db, id, chat, [waMsgId])).get(waMsgId)).toBe('submitted');
    } finally {
      await db.whatsAppAccount.deleteMany({ where: { id } });
      await db.$disconnect();
    }
  });
});
