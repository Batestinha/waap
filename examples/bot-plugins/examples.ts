import { z } from 'zod';
import type { BotHandler, Environment, PluginManifest } from '../../packages/plugin-sdk/src';

function example(id: string, title: string, environments: Environment[], commands: string[],
  messages: Record<string, string>, onExecution: NonNullable<BotHandler['onExecution']>) {
  const pluginId = 'example.' + id;
  const manifest: PluginManifest = {
    pluginId, name: title, author: { name: 'WABP examples' }, version: '1.0.0', kind: 'bot',
    execution: { version: 1, environments }, coreApiRange: '^0.4.0', sdkVersion: '0.4.0',
    messageNamespace: pluginId, descriptionKey: pluginId + '.description',
    defaultMessages: { [pluginId + '.description']: title, ...messages },
    commands, memberSubscriptions: [], requiredBotCapabilities: [], requiredPermissions: [], dangerousActions: [], backgroundJobs: [],
    cancellation: { workflows: [] }, configSchema: z.object({}).strict(), dependencies: [], integrations: []
  };
  return { manifest, onExecution };
}

export const notes = example('notes', 'Personal notebook', ['self'], ['/note'],
  { 'example.notes.saved': 'Note saved.', 'example.notes.empty': 'No note yet.' }, async ctx => {
    const text = ctx.conversation!.text.replace(/^\/note\s*/i, '').trim();
    if (!text) return { reply: String(await ctx.storage.read('note') ?? ctx.t('example.notes.empty')) };
    await ctx.storage.write('note', text);
    return { reply: ctx.t('example.notes.saved') };
  });

export const support = example('support', 'Private support', ['private'], ['/support'],
  { 'example.support.reply': 'We received your request.' }, async ctx => {
    await ctx.storage.write('lastRequest', ctx.conversation!.messageId);
    return { reply: ctx.t('example.support.reply') };
  });

export const heartbeat = example('heartbeat', 'Last scheduled check', ['background','console','integration'], [],
  { 'example.heartbeat.none': 'No check recorded.' }, async ctx => {
    if (ctx.environment !== 'console') await ctx.storage.write('lastRun', new Date().toISOString());
    return { reply: String(await ctx.storage.read('lastRun') ?? ctx.t('example.heartbeat.none')) };
  });

export const registration = example('registration', 'Event registration', ['group','community','private'], ['/join','/confirm'],
  { 'example.registration.prompt': 'Send {continuation} privately to confirm your place.',
    'example.registration.done': 'You are registered.' }, async ctx => {
    const key = 'registration-' + ctx.actorId;
    if (ctx.environment !== 'private' && ctx.conversation?.text.trim() === '/join') {
      await ctx.storage.write(key, 'pending');
      return { reply: ctx.t('example.registration.prompt'), continuePrivatelyWith: '/confirm' };
    }
    if (ctx.environment === 'private' && ctx.origin && ctx.conversation?.text.trim() === '/confirm' && await ctx.storage.read(key) === 'pending') {
      await ctx.storage.write(key, 'confirmed');
      return { reply: ctx.t('example.registration.done') };
    }
  });
