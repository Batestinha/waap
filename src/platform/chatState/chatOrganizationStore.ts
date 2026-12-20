import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  chatOrganizationActionSchema, chatOrganizationCollections, type ChatOrganizationAction,
  type ChatOrganizationCollection, type ChatOrganizationSnapshot
} from '../transport/chatStateEvents';

const storedOrganizationSchema = z.object({
  snapshot: z.object({ version: z.string(), startedAt: z.number(), businessLabels: z.boolean().optional() }).optional(),
  actions: z.array(chatOrganizationActionSchema)
});
type StoredOrganization = z.infer<typeof storedOrganizationSchema>;

export const normalizeOrganizationAddress = (address: string) => address.replace(/:[0-9]+@/u, '@')
  .replace(/@c\.us$/u, '@s.whatsapp.net').replace(/@hosted\.lid$/u, '@lid').replace(/@hosted$/u, '@s.whatsapp.net');

function keyOf(action: ChatOrganizationAction): string {
  switch (action.kind) {
    case 'favorites': return 'favorites';
    case 'list': return JSON.stringify([action.id]);
    case 'membership': return JSON.stringify([action.id, normalizeOrganizationAddress(action.chatId)]);
  }
}

/** Full reads have a collection version. Individual events carry per-entry action timestamps. */
export function mergeChatOrganization(previous: StoredOrganization, observation: ChatOrganizationAction[] | ChatOrganizationSnapshot): StoredOrganization | undefined {
  const snapshot = Array.isArray(observation) ? undefined : observation;
  const labelUpgrade = snapshot?.businessLabels !== undefined && previous.snapshot?.businessLabels === undefined;
  if (snapshot && previous.snapshot && (BigInt(snapshot.version) < BigInt(previous.snapshot.version)
      || snapshot.version === previous.snapshot.version && !labelUpgrade)) return;
  const incoming = Array.isArray(observation) ? observation : observation.actions;
  const actions = new Map(previous.actions.map(action => [keyOf(action), action]));
  if (snapshot) {
    const present = new Set(incoming.map(keyOf));
    for (const [key, action] of actions) {
      // Preserve live updates that can have arrived while the snapshot was fetching.
      if (!present.has(key) && action.at <= snapshot.startedAt) actions.delete(key);
    }
  }
  let changed = Boolean(snapshot);
  for (const action of incoming) {
    const key = keyOf(action);
    const current = actions.get(key);
    if (current && (action.at < current.at || action.at === current.at && !labelUpgrade)) continue;
    if (!current && !snapshot && previous.snapshot && action.at <= previous.snapshot.startedAt) continue;
    actions.set(key, action);
    changed = true;
  }
  if (!changed) return;
  return { snapshot: snapshot ? { version: snapshot.version, startedAt: snapshot.startedAt, businessLabels: snapshot.businessLabels ?? previous.snapshot?.businessLabels } : previous.snapshot, actions: [...actions.values()] };
}

type OrganizationRow = { runtimeBindingId: string; collection: string; state: Prisma.JsonValue };

export async function readChatOrganization(db: PrismaClient, bindingIds: readonly string[]) {
  if (!bindingIds.length) return [];
  const rows = await db.$queryRaw<OrganizationRow[]>`
    SELECT "runtimeBindingId", collection, state FROM "WaChatOrganization"
    WHERE "runtimeBindingId" IN (${Prisma.join(bindingIds)})`;
  return rows.flatMap(row => {
    const result = storedOrganizationSchema.safeParse(row.state);
    return result.success ? [{ ...row, state: result.data }] : [];
  });
}

export async function missingChatOrganization(db: PrismaClient, bindingId: string): Promise<ChatOrganizationCollection[]> {
  const known = new Set((await readChatOrganization(db, [bindingId])).filter(row =>
    row.collection === 'lists' ? row.state.snapshot?.businessLabels !== undefined
      : row.state.snapshot || row.state.actions.some(action => action.kind === 'favorites')
  ).map(row => row.collection));
  return chatOrganizationCollections.filter(collection => !known.has(collection));
}

export async function writeChatOrganization(db: PrismaClient, bindingId: string, collection: ChatOrganizationCollection,
  observation: ChatOrganizationAction[] | ChatOrganizationSnapshot): Promise<boolean> {
  return db.$transaction(async tx => {
    // Serialize each collection across observation handlers and overlapping runtime processes.
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['chat-organization', bindingId, collection])}, 0))`;
    const [row] = await tx.$queryRaw<[{ state: Prisma.JsonValue }?]>`
      SELECT state FROM "WaChatOrganization" WHERE "runtimeBindingId" = ${bindingId} AND collection = ${collection}`;
    const previous = row ? storedOrganizationSchema.parse(row.state) : { actions: [] };
    const merged = mergeChatOrganization(previous, observation);
    if (!merged) return false;
    await tx.$executeRaw`
      INSERT INTO "WaChatOrganization" ("runtimeBindingId", collection, state)
      VALUES (${bindingId}, ${collection}, ${JSON.stringify(merged)}::jsonb)
      ON CONFLICT ("runtimeBindingId", collection) DO UPDATE SET state = EXCLUDED.state`;
    return true;
  });
}
