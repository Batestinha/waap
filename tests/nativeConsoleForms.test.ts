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
import { composerCapabilities, nativeCapabilityCatalog, requireNativeOperation } from '../src/platform/whatsappControls/nativeCapabilityCatalog';

describe('the selected account’s paperclip', () => {
  const chat = '10000000001@lid';
  const methods = ['sendText', 'sendNativePrompt', 'sendNativeAlbumPart'];
  const controls = (canSend: boolean, nativeMethods: string[], id = chat, language: 'en' | 'pt' = 'en') =>
    composerCapabilities(nativeCapabilityCatalog(language), { canSend, nativeMethods }, id, language);

  it('offers every native action on any account, limited only by the account and its providers', () => {
    const menu = controls(true, methods);
    for (const id of ['buttons', 'list', 'inline-form', 'album']) {
      expect(menu.find(item => item.id === id)).toMatchObject({ enabled: true });
      expect(() => requireNativeOperation('message', id)).not.toThrow();
    }
    // A table sent as text never looked like a table to the recipient, so it is no longer offered.
    expect(menu.find(item => item.id === 'text-table')).toBeUndefined();
    expect(() => requireNativeOperation('message', 'text-table')).toThrow('Unknown native operation');
    for (const id of ['event.rsvp', 'event.edit', 'carousel']) expect(() => requireNativeOperation('web', id)).not.toThrow();
    for (const id of ['privacy.set', 'timer.set', 'channel.create', 'status.audience.set']) expect(() => requireNativeOperation('account', id)).not.toThrow();
    expect(nativeCapabilityCatalog('en').filter(item => item.route !== 'cloud' && item.id !== 'published-form').every(item => item.enabled)).toBe(true);
    expect(() => requireNativeOperation('message', 'no-such-control')).toThrow('Unknown native operation');
    expect(menu.find(item => item.id === 'carousel')).toMatchObject({ enabled: false, unavailableReason: 'No connected provider has this sending method enabled.' });
    expect(controls(true, [...methods, 'sendNativeWebMessage']).find(item => item.id === 'carousel')).toMatchObject({ enabled: true });
    expect(menu.find(item => item.id === 'published-form')).toMatchObject({ enabled: false, unavailableReason: expect.stringContaining('verified WhatsApp Business account') });
    expect(() => requireNativeOperation('message', 'published-form')).toThrow();
  });

  it('accepts a published form for a verified Business account without a fixture or a Cloud number', () => {
    const business = { appType: 'business' };
    const catalog = nativeCapabilityCatalog('en', business);
    const menu = composerCapabilities(catalog, { canSend: true, nativeMethods: methods }, chat, 'en');
    expect(menu.find(item => item.id === 'published-form')?.enabled).toBe(true);
    expect(() => requireNativeOperation('message', 'published-form', business)).not.toThrow();
    expect(() => requireNativeOperation('cloud', 'list', business)).toThrow();
    for (const appType of ['unknown', 'personal']) {
      const account = { appType, cloudConfigured: true };
      expect(() => requireNativeOperation('message', 'published-form', account)).toThrow();
    }
  });

  it('respects disabled sending and missing methods and explains the private-chat requirement in a group', () => {
    expect(controls(false, methods).filter(item => item.enabled)).toEqual([]);
    expect(controls(true, [], chat, 'pt').find(item => item.id === 'list')).toMatchObject({ enabled: false, unavailableReason: expect.stringContaining('fornecedor') });
    expect(controls(true, methods, 'test@g.us').find(item => item.id === 'inline-form')).toMatchObject({ enabled: false, requirement: 'private-chat', unavailableReason: expect.stringContaining('private chat') });
    expect(controls(true, methods, 'test@g.us').map(item => item.id)).not.toContain('published-form');
  });
});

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
      await db.waMessage.deleteMany({ where: { runtimeBindingId: id } });
      await db.whatsAppAccount.deleteMany({ where: { id } });
      await db.$disconnect();
    }
  });
});
