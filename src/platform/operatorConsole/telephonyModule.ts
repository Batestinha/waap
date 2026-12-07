import { z } from 'zod';
import type { OperatorConsoleModule } from './moduleRegistry';

export const TELEPHONY_PAGE_PATH = '/operations/telephony';
export const TELEPHONY_STATUS_API = '/api/v1/telephony/status';

const profileParamsSchema = z.object({ profileId: z.string().min(1).max(32) });
const carrierParamsSchema = z.object({ carrierId: z.string().min(1).max(40) });
const downloadParamsSchema = z.object({ downloadId: z.string().min(1).max(64) });

/**
 * The modem and eSIM card that hold the bots' numbers (ops/telephony): its own page (the card's profiles, carrier
 * rules, recent SMS and calls), and the routes that change them. The page is listed only when this install has a
 * telephony sidecar; the routes answer 404 without one.
 */
export function telephonyModule(options: { telephony?: boolean } = {}): OperatorConsoleModule {
  return {
    manifest: {
      id: 'telephony',
      title: 'Telephony',
      description: 'The SIM card that holds the bots\' numbers.',
      navOrder: 37,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'telephony',
        title: 'Telephony',
        navLabel: 'Telephony',
        description: 'The eSIM card that holds the bots\' numbers: which number each profile carries, what keeps each one alive by its carrier\'s rules, and the SMS and calls they received.',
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
        if (!deps.telephony) throw Object.assign(new Error('This install has no telephony service.'), { statusCode: 404 });
        return deps.telephony;
      };
      const profileId = (params: unknown) => profileParamsSchema.parse(params).profileId;
      const carrierId = (params: unknown) => carrierParamsSchema.parse(params).carrierId;
      server.get(TELEPHONY_STATUS_API, async () => (deps.telephony ? deps.telephony.status() : { available: false }));
      server.patch('/api/v1/telephony/profiles/:profileId', async (request) => telephony().patchProfile(profileId(request.params), request.body));
      server.post('/api/v1/telephony/profiles/:profileId/delete', async (request) => telephony().deleteProfile(profileId(request.params), request.body));
      server.post('/api/v1/telephony/profiles/:profileId/ussd', async (request) => telephony().ussd(profileId(request.params), request.body));
      server.post('/api/v1/telephony/profiles/:profileId/retention', async (request) => telephony().runRetention(profileId(request.params), request.body));
      server.post('/api/v1/telephony/downloads', async (request) => telephony().download(request.body));
      server.get('/api/v1/telephony/downloads/:downloadId', async (request) =>
        telephony().downloadState(downloadParamsSchema.parse(request.params).downloadId));
      server.put('/api/v1/telephony/carriers/:carrierId', async (request) => telephony().putCarrier(carrierId(request.params), request.body));
      server.delete('/api/v1/telephony/carriers/:carrierId', async (request) => telephony().deleteCarrier(carrierId(request.params)));
    }
  };
}
