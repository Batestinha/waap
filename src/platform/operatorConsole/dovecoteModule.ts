import { z } from 'zod';
import type { OperatorConsoleModule } from './moduleRegistry';

export const DOVECOTE_PAGE_PATH = '/operations/dovecote';
export const DOVECOTE_STATUS_API = '/api/v1/dovecote/status';

const profileParamsSchema = z.object({ profileId: z.string().min(1).max(32) });

/**
 * The bots' numbers in Dovecote, the phone-number platform (Batestinha/dovecote): its own page (the numbers
 * Dovecote's admin gave the console, recent SMS and calls), and the routes an owner has: a number's label, note and
 * collection, and reporting a number in a phone as used. Adding numbers, carrier rules, USSD, deletes and moving
 * numbers to and from phones are Dovecote's admin's. The page is listed only when this install has Dovecote; the
 * routes answer 404 without it.
 */
export function dovecoteModule(options: { dovecote?: boolean } = {}): OperatorConsoleModule {
  return {
    manifest: {
      id: 'dovecote',
      title: 'Dovecote',
      description: 'The bots\' numbers in Dovecote, the phone-number platform.',
      navOrder: 37,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'dovecote',
        title: 'Dovecote',
        navLabel: 'Dovecote',
        description: 'The bots\' numbers in Dovecote: what each one is for, what keeps it alive by its carrier\'s rules, and the SMS and calls it received.',
        path: DOVECOTE_PAGE_PATH,
        apiPath: DOVECOTE_STATUS_API,
        renderer: 'dovecote',
        order: 41.6,
        runtimeContext: 'hidden',
        refreshIntervalMs: 15_000,
        mutation: 'durable',
        permission: 'bot.runtime.manage',
        ...(options.dovecote ? {} : { navHidden: true })
      }]
    },
    registerRoutes(server, deps) {
      const dovecote = () => {
        if (!deps.dovecote) throw Object.assign(new Error('This install has no Dovecote.'), { statusCode: 404 });
        return deps.dovecote;
      };
      const profileId = (params: unknown) => profileParamsSchema.parse(params).profileId;
      server.get(DOVECOTE_STATUS_API, async () => (deps.dovecote ? deps.dovecote.status() : { available: false }));
      server.get('/api/v1/dovecote/inventory', async () => deps.dovecote?.accountInventory() ?? { available: false });
      server.patch('/api/v1/dovecote/profiles/:profileId', async (request) => dovecote().patchProfile(profileId(request.params), request.body));
      server.post('/api/v1/dovecote/profiles/:profileId/activity', async (request) => dovecote().reportActivity(profileId(request.params)));
    }
  };
}
