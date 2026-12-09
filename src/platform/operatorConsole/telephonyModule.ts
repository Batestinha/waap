import { z } from 'zod';
import type { OperatorConsoleModule } from './moduleRegistry';

export const TELEPHONY_PAGE_PATH = '/operations/telephony';
export const TELEPHONY_STATUS_API = '/api/v1/telephony/status';

const profileParamsSchema = z.object({ profileId: z.string().min(1).max(32) });

/**
 * The bots' numbers in Columbarium, the telephony platform (Batestinha/columbarium): its own page (the numbers
 * Columbarium's admin gave the console, recent SMS and calls), and the routes an owner has: a number's label, note and
 * collection, and reporting a number in a phone as used. Adding numbers, carrier rules, USSD, deletes and moving
 * numbers to and from phones are Columbarium's admin's. The page is listed only when this install has Columbarium; the
 * routes answer 404 without it.
 */
export function telephonyModule(options: { telephony?: boolean } = {}): OperatorConsoleModule {
  return {
    manifest: {
      id: 'telephony',
      title: 'Telephony',
      description: 'The bots\' numbers in Columbarium, the telephony platform.',
      navOrder: 37,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'telephony',
        title: 'Telephony',
        navLabel: 'Telephony',
        description: 'The bots\' numbers in Columbarium: what each one is for, what keeps it alive by its carrier\'s rules, and the SMS and calls it received.',
        path: TELEPHONY_PAGE_PATH,
        apiPath: TELEPHONY_STATUS_API,
        renderer: 'telephony',
        order: 41.6,
        runtimeContext: 'hidden',
        refreshIntervalMs: 15_000,
        mutation: 'durable',
        permission: 'bot.runtime.manage',
        ...(options.telephony ? {} : { navHidden: true })
      }]
    },
    registerRoutes(server, deps) {
      const telephony = () => {
        if (!deps.telephony) throw Object.assign(new Error('This install has no Columbarium.'), { statusCode: 404 });
        return deps.telephony;
      };
      const profileId = (params: unknown) => profileParamsSchema.parse(params).profileId;
      server.get(TELEPHONY_STATUS_API, async () => (deps.telephony ? deps.telephony.status() : { available: false }));
      server.patch('/api/v1/telephony/profiles/:profileId', async (request) => telephony().patchProfile(profileId(request.params), request.body));
      server.post('/api/v1/telephony/profiles/:profileId/activity', async (request) => telephony().reportActivity(profileId(request.params)));
    }
  };
}
