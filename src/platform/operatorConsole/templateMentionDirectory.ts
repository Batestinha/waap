import type { PrismaClient } from '@prisma/client';
import { PluginConsoleGroupDirectory } from './pluginConsoleGroupDirectory';
import type { TemplateMentionReference } from '../../../packages/plugin-sdk/src/templates';

export interface TemplateMentionChoice { reference: TemplateMentionReference; label: string; description?: string }
interface DirectoryContext { runtimeBindingId: string; whatsAppAccountId: string }
interface DirectoryQuery { scopeId: string; query: string; offset: number; people: boolean; groups: boolean }

/** Account and scope boundaries are checked before reading the existing group/member directory. */
export class TemplateMentionDirectory {
  private readonly cached = new Map<string, { expires: number; people: Promise<TemplateMentionChoice[]> }>();
  constructor(private readonly db: PrismaClient, private readonly liveDetail: (runtimeBindingId: string, chatId: string) => Promise<unknown>) {}
  async search(context: DirectoryContext, query: DirectoryQuery) {
    const directory = new PluginConsoleGroupDirectory(this.db, context);
    const groups = await directory.covered([query.scopeId]);
    const choices: TemplateMentionChoice[] = query.groups ? groups.filter(group => group.chatId.endsWith('@g.us')).map(group => ({
      reference: { kind: 'group', id: group.chatId, label: group.displayName || group.chatId },
      label: group.displayName || group.chatId, description: 'Group'
    })) : [];
    if (query.people) {
      const key = JSON.stringify([context.runtimeBindingId, query.scopeId, groups.map(group => group.chatId).sort()]);
      let cached = this.cached.get(key);
      if (!cached || cached.expires <= Date.now()) {
        const people = this.people(context.runtimeBindingId, groups.map(group => group.chatId));
        cached = { expires: Date.now() + 30_000, people };
        this.cached.set(key, cached);
        if (this.cached.size > 64) this.cached.delete(this.cached.keys().next().value!);
        void people.catch(() => { this.cached.delete(key); });
      }
      choices.push(...await cached.people);
    }
    const needle = query.query.toLocaleLowerCase();
    const matched = choices.filter(choice => `${choice.label} ${choice.reference.kind === 'all' ? '' : choice.reference.id}`.toLocaleLowerCase().includes(needle))
      .sort((left, right) => left.label.localeCompare(right.label) || JSON.stringify(left.reference).localeCompare(JSON.stringify(right.reference)));
    const end = query.offset + 30;
    return { items: matched.slice(query.offset, end), ...(end < matched.length ? { nextOffset: end } : {}) };
  }
  private async people(runtimeBindingId: string, groupIds: string[]): Promise<TemplateMentionChoice[]> {
    const people = new Map<string, TemplateMentionChoice>();
    for (let offset = 0; offset < groupIds.length; offset += 4) {
      const details = await Promise.all(groupIds.slice(offset, offset + 4).map(chatId => this.liveDetail(runtimeBindingId, chatId)));
      for (const detail of details) {
        const record = object(detail);
        const participants = Array.isArray(record.participants) ? record.participants : [];
        const contacts = new Map((Array.isArray(record.contacts) ? record.contacts : []).map(item => {
          const person = object(item); return [person.identityId, person.displayName];
        }));
        for (const item of participants) {
          const person = object(item);
          if (person.isBot || typeof person.identityId !== 'string' || !person.identityId) continue;
          const label = typeof person.displayName === 'string' && person.displayName.trim() ? person.displayName
            : typeof contacts.get(person.identityId) === 'string' ? contacts.get(person.identityId) as string
            : typeof person.wid === 'string' ? person.wid.split('@')[0]! : person.identityId;
          people.set(person.identityId, { reference: { kind: 'person', id: person.identityId, label }, label, description: 'Person' });
        }
      }
    }
    return [...people.values()];
  }
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
