import { z } from 'zod';
import { jsonSchemaForZodObject } from '../../../packages/plugin-sdk/src/assistant-tools';
import { throwIfAborted } from './cancellation';
import { truncateActivityText } from './selfActivity';
import type { AssistantTool, AssistantToolContext, AssistantToolRegistry } from './tools';

/**
 * Plugins report their scheduled member-visible posts through an ordinary assistant read
 * named `<pluginId>.upcoming-posts`. Its input is {hours?, limit?, chat?}: chat 'group' asks
 * about the call's group, 'private' about what the requester will receive in their private
 * chat with the bot. It answers with structured items, and the host renders them. Those
 * reads are not offered to the model directly: assistant.activity.upcoming asks every
 * eligible one and merges the answers.
 */
export const ASSISTANT_UPCOMING_POSTS_TOOL = 'assistant.activity.upcoming';
export const UPCOMING_POSTS_READ_SUFFIX = '.upcoming-posts';
export const UPCOMING_POSTS_MAX_HOURS = 336;

const UPCOMING_DEFAULT_HOURS = 168;
const UPCOMING_DEFAULT_LIMIT = 15;
const PROVIDER_TIMEOUT_MS = 8_000;

export const upcomingPostsInputSchema = z.object({
  hours: z.number().int().min(1).max(UPCOMING_POSTS_MAX_HOURS).optional(),
  limit: z.number().int().min(1).max(20).optional()
}).strict();

export const upcomingPostItemSchema = z.object({
  at: z.string().datetime({ offset: true }),
  kind: z.string().trim().min(1).max(40),
  subject: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(300).optional()
}).passthrough();

const upcomingPostsOutputSchema = z.object({
  items: z.array(z.unknown()).max(50)
}).passthrough();

export type UpcomingPostItem = z.infer<typeof upcomingPostItemSchema>;

export function isUpcomingPostsRead(tool: AssistantTool): boolean {
  const { name, pluginId } = tool.descriptor;
  return Boolean(pluginId) && name === `${pluginId}${UPCOMING_POSTS_READ_SUFFIX}`;
}

/**
 * Replaces the plugins' upcoming-posts reads with one aggregate tool, offered only when at
 * least one such read is eligible for this requester and scope.
 */
export function withUpcomingPostsTool(registry: AssistantToolRegistry): AssistantToolRegistry {
  const tools = registry.list();
  const providers = tools.filter(isUpcomingPostsRead);
  if (providers.length === 0) {
    return registry;
  }
  const offered = [...tools.filter((tool) => !isUpcomingPostsRead(tool)), upcomingPostsTool(providers)]
    .sort((left, right) => left.descriptor.name.localeCompare(right.descriptor.name));
  const byName = new Map(offered.map((tool) => [tool.descriptor.name, tool]));
  return { list: () => [...offered], get: (name) => byName.get(name) };
}

const linesOutputSchema = z.object({ lines: z.array(z.string().min(1).max(1000)).max(80) }).strict();

function upcomingPostsTool(
  providers: AssistantTool[]
): AssistantTool<z.infer<typeof upcomingPostsInputSchema>, z.infer<typeof linesOutputSchema>> {
  return {
    descriptor: {
      name: ASSISTANT_UPCOMING_POSTS_TOOL,
      description: 'List posts this bot account has scheduled for the current chat, such as reminders, poll closes or digests, as reported by its features. Read-only. Features that do not report schedules are named as unchecked.',
      inputSchema: jsonSchemaForZodObject({
        hours: { type: 'integer', minimum: 1, maximum: UPCOMING_POSTS_MAX_HOURS },
        limit: { type: 'integer', minimum: 1, maximum: 20 }
      }),
      outputSchema: jsonSchemaForZodObject({
        lines: { type: 'array', maxItems: 80, items: { type: 'string', minLength: 1, maxLength: 1000 } }
      }, ['lines']),
      mutation: 'none',
      dangerous: false,
      approval: 'never'
    },
    inputSchema: upcomingPostsInputSchema,
    outputSchema: linesOutputSchema,
    async run(ctx, input) {
      throwIfAborted(ctx.signal);
      const hours = input.hours ?? UPCOMING_DEFAULT_HOURS;
      const limit = input.limit ?? UPCOMING_DEFAULT_LIMIT;
      const now = new Date();
      const until = now.getTime() + hours * 3_600_000;
      const admin = ctx.context.plane === 'platform_admin';
      // In a private chat, report what the requester receives there and, when a group is the
      // subject of the conversation, that group's posts as well.
      const chats: Array<'group' | 'private'> = ctx.chatSurface === 'private'
        ? (ctx.groupWid ? ['private', 'group'] : ['private'])
        : ['group'];
      const results = await Promise.all(providers.flatMap((provider) => chats.map(async (chat) => ({
        provider,
        chat,
        outcome: await askProvider(provider, ctx, { hours, limit, chat })
      }))));
      throwIfAborted(ctx.signal);
      const checked = new Set<string>();
      const failed = new Set<string>();
      const items: Array<UpcomingPostItem & { feature: string; where: string }> = [];
      for (const { provider, chat, outcome } of results) {
        const feature = featureLabel(provider, ctx, admin);
        if (!outcome.ok) {
          failed.add(feature);
          continue;
        }
        checked.add(feature);
        const where = chats.length > 1 ? (chat === 'private' ? ' (in your private chat)' : ' (in the group)') : '';
        for (const item of outcome.items) {
          const time = Date.parse(item.at);
          if (time >= now.getTime() - 60_000 && time <= until) {
            items.push({ ...item, feature, where });
          }
        }
      }
      for (const feature of checked) failed.delete(feature);
      items.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
      const shown = items.slice(0, limit);
      const lines: string[] = [];
      if (shown.length === 0) {
        lines.push(checked.size
          ? `Nothing is scheduled for this chat in the next ${hours} hours by: ${[...checked].join(', ')}.`
          : 'I could not check any scheduled posts for this chat.');
      } else {
        lines.push(`Posts scheduled for this chat in the next ${hours} hours, soonest first:`);
        lines.push(...shown.map((item) => truncateActivityText(
          `${scheduleTime(item.at, now)} · my ${item.feature} feature${item.where} · ${item.kind}: ${item.subject}${item.detail ? ` — ${item.detail}` : ''}`,
          1000
        )));
        if (items.length > shown.length) {
          lines.push(`${items.length - shown.length} more scheduled posts are not shown.`);
        }
        lines.push(`Features checked: ${[...checked].join(', ')}.`);
      }
      if (failed.size) {
        lines.push(`I could not check: ${[...failed].join(', ')}.`);
      }
      lines.push('Features that do not report schedules were not checked, so other automatic posts are possible.');
      return { content: { lines } };
    }
  };
}

async function askProvider(
  provider: AssistantTool,
  ctx: AssistantToolContext,
  input: { hours: number; limit: number; chat: 'group' | 'private' }
): Promise<{ ok: true; items: UpcomingPostItem[] } | { ok: false }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  ctx.signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, PROVIDER_TIMEOUT_MS);
  try {
    const run = Promise.resolve(provider.run({ ...ctx, signal: controller.signal }, input));
    const result = await Promise.race([
      run,
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true });
      })
    ]);
    const output = upcomingPostsOutputSchema.safeParse(result.content);
    if (!output.success) {
      return { ok: false };
    }
    return {
      ok: true,
      items: output.data.items.flatMap((item) => {
        const parsed = upcomingPostItemSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', abort);
  }
}

function featureLabel(provider: AssistantTool, ctx: AssistantToolContext, admin: boolean): string {
  const pluginId = provider.descriptor.pluginId ?? '';
  const name = ctx.context.plugins.find((plugin) => plugin.pluginId === pluginId)?.name || 'unnamed';
  return admin ? `${name} (${pluginId})` : name;
}

function scheduleTime(at: string, now: Date): string {
  const time = new Date(at);
  const minutes = Math.max(0, Math.round((time.getTime() - now.getTime()) / 60_000));
  const inText = minutes < 60 ? `in ${minutes} min`
    : minutes < 48 * 60 ? `in ${Math.round(minutes / 60)} h`
      : `in ${Math.round(minutes / 1440)} days`;
  return `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC (${inText})`;
}
