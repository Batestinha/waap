import { z } from 'zod';
import type { OperatorConsoleModule } from './moduleRegistry';

export const PRIMARY_DEVICE_PAGE_PATH = '/operations/primary-device';
export const PRIMARY_DEVICE_STATUS_API = '/api/v1/primary-device/status';

const sessionIdParamsSchema = z.object({ sessionId: z.string().min(1) });
const onboardingIdParamsSchema = z.object({ onboardingId: z.string().uuid() });
const exitNameParamsSchema = z.object({ name: z.string().min(1).max(64) });

/**
 * The accounts' primary device: its own page (what it runs and does, which account each slot holds), and the
 * routes that connect, link and move accounts through it. The page is listed only when this install has one; the
 * routes answer 404 "no primary device" without one, and the account pages fall back to linking by hand.
 */
export function primaryDeviceModule(options: { primaryDevice?: boolean } = {}): OperatorConsoleModule {
  return {
    manifest: {
      id: 'primary-device',
      title: 'Primary device',
      description: 'The device that holds the bots\' WhatsApp accounts.',
      navOrder: 36,
      permissions: ['operator_console.read', 'bot.runtime.manage'],
      actions: [],
      pages: [{
        id: 'primary-device',
        title: 'Device Pool',
        navLabel: 'Device Pool',
        description: 'The device that holds the bots\' WhatsApp accounts: whether it runs, what it is doing, and which account each of its WhatsApp apps holds.',
        path: PRIMARY_DEVICE_PAGE_PATH,
        apiPath: PRIMARY_DEVICE_STATUS_API,
        renderer: 'primaryDevice',
        rendererOptions: { views: [
          { value: 'overview', label: 'Overview' }, { value: 'placement', label: 'Placement' },
          { value: 'exits', label: 'Exits' }, { value: 'activity', label: 'Activity' }
        ] },
        order: 41.5,
        runtimeContext: 'hidden',
        refreshIntervalMs: 10_000,
        mutation: 'durable',
        permission: 'bot.runtime.manage',
        ...(options.primaryDevice ? {} : { navHidden: true })
      }]
    },
    registerRoutes(server, deps) {
      // Number-only onboarding through the primary device (see primaryDeviceOnboarding.ts).
      const onboarding = () => {
        if (!deps.primaryDeviceOnboarding) {
          throw Object.assign(new Error('This install has no primary device.'), { statusCode: 404 });
        }
        return deps.primaryDeviceOnboarding;
      };
      const device = () => {
        if (!deps.primaryDevice) {
          throw Object.assign(new Error('This install has no primary device.'), { statusCode: 404 });
        }
        return deps.primaryDevice;
      };
      const sessionId = (params: unknown) => decodeURIComponent(sessionIdParamsSchema.parse(params).sessionId);
      // The device itself: what it runs and does, and which account each slot holds.
      server.get(PRIMARY_DEVICE_STATUS_API, async () => (deps.primaryDevice ? deps.primaryDevice.status() : { available: false }));
      server.get('/api/v1/primary-device/inventory', async () => deps.primaryDevice?.accountInventory() ?? { available: false });
      server.post('/api/v1/primary-device/check', async () => device().startCheck());
      // Where new and moving accounts go: the policy, and one account's own entry.
      server.post('/api/v1/primary-device/placement/preview', async (request) => device().previewPlacement(request.body));
      server.put('/api/v1/primary-device/placement', async (request) => device().updatePolicy(request.body));
      server.put('/api/v1/primary-device/accounts/:sessionId/companion-exit', async request =>
        device().updateCompanionExit(sessionId(request.params), request.body));
      server.put('/api/v1/primary-device/accounts/:sessionId/placement', async (request) =>
        device().updateAccountPlacement(sessionId(request.params), request.body));
      // Exits for identities of their own, for any provider (primaryDeviceExits.ts).
      server.post('/api/v1/primary-device/exits', async (request) => device().addExit(request.body));
      server.post('/api/v1/primary-device/exits/keys', async (request) => device().makeExitKey(request.body));
      server.put('/api/v1/primary-device/exits/settings', async (request) => device().updateExitSettings(request.body));
      server.delete('/api/v1/primary-device/exits/:name', async (request) =>
        device().removeExit(exitNameParamsSchema.parse(request.params).name));
      server.get('/api/v1/primary-device/onboarding', async () => ({
        available: Boolean(deps.primaryDeviceOnboarding),
        onboarding: deps.primaryDeviceOnboarding?.latest() ?? null
      }));
      server.post('/api/v1/primary-device/onboarding', async (request) => onboarding().start(request.body));
      server.get('/api/v1/primary-device/onboarding/:onboardingId', async (request) =>
        onboarding().get(onboardingIdParamsSchema.parse(request.params).onboardingId));
      server.post('/api/v1/primary-device/onboarding/:onboardingId/code', async (request) =>
        onboarding().submitCode(onboardingIdParamsSchema.parse(request.params).onboardingId, request.body));
      server.post('/api/v1/primary-device/onboarding/:onboardingId/pin', async (request) =>
        onboarding().submitPin(onboardingIdParamsSchema.parse(request.params).onboardingId, request.body));
      server.post('/api/v1/primary-device/onboarding/:onboardingId/cancel', async (request) =>
        onboarding().cancel(onboardingIdParamsSchema.parse(request.params).onboardingId));
      // An account the device holds: its record there, linking its providers again, its linked devices.
      server.get('/api/v1/primary-device/accounts/:sessionId', async (request) =>
        (deps.primaryDevice ? deps.primaryDevice.account(sessionId(request.params)) : { available: false }));
      server.post('/api/v1/primary-device/connect', async (request) => onboarding().connect(request.body));
      server.post('/api/v1/primary-device/accounts/:sessionId/linked-devices', async (request) =>
        device().startLinkedDevices(sessionId(request.params)));
      // An account's console WhatsApp Web workspace, linked by the primary device instead of a QR.
      server.post('/api/v1/primary-device/workspace-link', async (request) => onboarding().linkWorkspaceNow(request.body));
      server.get('/api/v1/primary-device/workspace-link/:sessionId', async (request) => ({
        link: onboarding().workspaceLink(sessionId(request.params))
      }));
      // Which WhatsApp app holds an account on the primary device, and moving it to the other one.
      server.get('/api/v1/primary-device/accounts/:sessionId/app', async (request) => onboarding().accountApp(sessionId(request.params)));
      server.post('/api/v1/primary-device/move', async (request) => onboarding().move(request.body));
    }
  };
}
