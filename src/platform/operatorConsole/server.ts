import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { OperatorConsoleConfig, OperatorConsoleFrontendStatus } from './types';
import { OperatorConsoleAuth } from './auth';
import { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { OperatorConsoleOperationsService } from './operationsService';
import { OperatorConsoleModuleRegistry } from './moduleRegistry';
import { ControlCatalogService } from './controlCatalog';
import type { ControlDescriptor } from './controlCatalog';
import { TailscaleAccessService } from './tailscaleAccess';
import { OperatorConsoleWhatsAppLinkService } from './whatsappLinkService';
import { OperatorConsoleWhatsAppWebSessionService } from './whatsappWebSessionService';
import { OperatorConsolePluginPageService, type OperatorConsolePluginPageProvider } from './pluginPageService';
import type { OperatorConsoleNotificationCenterProvider } from './notificationCenterService';

const authSessionSchema = z.object({
  token: z.string().min(1)
});

const operatorConsoleActionParamsSchema = z.object({
  actionId: z.string().min(1)
});

const operatorConsoleActionBodySchema = z.object({
  envFile: z.string().trim().min(1).optional()
}).passthrough();

const operatorConsoleControlParamsSchema = z.object({
  id: z.string().min(1)
});

const operatorConsoleControlQuerySchema = z.object({
  runtimeBindingId: z.string().min(1).optional(),
  scopeId: z.string().min(1).optional()
});

const FRONTEND_BUILD_METADATA_FILE = 'operator-console-build.json';
const FRONTEND_BUILD_REQUEST_HEADER = 'x-operator-console-frontend-build-id';
const FRONTEND_BUILD_RESPONSE_HEADER = 'x-operator-console-served-frontend-build-id';
const FRONTEND_STALE_RESPONSE_HEADER = 'x-operator-console-frontend-stale';

export interface OperatorConsoleServerDeps {
  config: OperatorConsoleConfig;
  auth: OperatorConsoleAuth;
  accountRuntimes: OperatorConsoleAccountRuntimeService;
  operations: OperatorConsoleOperationsService;
  registry: OperatorConsoleModuleRegistry;
  whatsappLinks?: OperatorConsoleWhatsAppLinkService | undefined;
  whatsappWeb?: OperatorConsoleWhatsAppWebSessionService | undefined;
  tailscale?: TailscaleAccessService | undefined;
  controlCatalog?: ControlCatalogService | undefined;
  pluginPages?: OperatorConsolePluginPageProvider | undefined;
  notifications?: OperatorConsoleNotificationCenterProvider | undefined;
}

export function createOperatorConsoleServer(deps: OperatorConsoleServerDeps): FastifyInstance {
  const server = fastify({
    logger: false,
    bodyLimit: deps.config.maxBodyBytes
  });
  const staticRoot = path.join(deps.config.repoRoot, 'dist', 'operator-console-client');
  const frontendBuild = readFrontendBuildMetadata(staticRoot);
  const catalog = deps.controlCatalog ?? new ControlCatalogService(
    deps.config,
    undefined,
    undefined,
    { operations: deps.operations }
  );
  const tailscale = deps.tailscale ?? new TailscaleAccessService(deps.config);
  const whatsappLinks = deps.whatsappLinks ?? new OperatorConsoleWhatsAppLinkService(deps.config, deps.accountRuntimes);
  const whatsappWeb = deps.whatsappWeb ?? new OperatorConsoleWhatsAppWebSessionService(deps.config);
  const pluginPages = deps.pluginPages ?? new OperatorConsolePluginPageService();

  server.addHook('onRequest', async (request, reply) => {
    assertTrustedOrigin(request, deps.config);
    if (!request.url.startsWith('/api/')) {
      return;
    }
    if (
      request.url === '/api/v1/auth/status' ||
      request.url === '/api/v1/auth/session' ||
      request.url === '/api/v1/operator-console/manifest' ||
      request.url === '/api/settings' ||
      request.url === '/api/v1/health' ||
      isEventsCalendarSubscriptionRequest(request.url)
    ) {
      return;
    }
    try {
      deps.auth.requireRequest(request);
    } catch {
      reply.code(401).send({ error: 'Authentication required.' });
    }
  });
  server.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
      const frontend = frontendStatusForRequest(frontendBuild, request);
      if (frontend.buildId) {
        reply.header(FRONTEND_BUILD_RESPONSE_HEADER, frontend.buildId);
      }
      if (frontend.stale) {
        reply.header(FRONTEND_STALE_RESPONSE_HEADER, 'true');
      }
    }
    return payload;
  });

  server.setErrorHandler((error: FastifyError, _request, reply) => {
    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 400;
    reply.code(statusCode).send({ error: error.message });
  });

  server.get('/health', async () => ({ ok: true, service: 'operator-console' }));
  server.get('/api/v1/health', async () => ({ ok: true, service: 'operator-console' }));
  server.get('/api/settings', async () => deps.accountRuntimes.launcherState());
  server.get('/api/v1/operator-console/manifest', async (request) =>
    deps.registry.manifest(deps.config, [], frontendStatusForRequest(frontendBuild, request)));
  server.get('/api/v1/operator-console/private-manifest', async (request) =>
    deps.registry.manifest(deps.config, await pluginPages.moduleManifests(), frontendStatusForRequest(frontendBuild, request)));
  server.get('/api/v1/operator-console/catalog', async () => catalog.catalog());
  server.get('/api/v1/operator-console/catalog/search', async (request) => {
    const query = request.query as { q?: string | undefined };
    return catalog.search(query.q ?? '');
  });
  server.get('/api/v1/operator-console/controls', async (request) => {
    const query = operatorConsoleControlQuerySchema.parse(request.query ?? {});
    const descriptors = await catalog.listControls();
    const controls = await Promise.all(descriptors
      .filter((control) => query.runtimeBindingId || !controlRequiresRuntime(control))
      .map((control) => catalog.controlValue(control.id, query)));
    return { controls };
  });
  server.get('/api/v1/operator-console/controls/:id', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    const query = operatorConsoleControlQuerySchema.parse(request.query ?? {});
    return catalog.controlValue(id, query);
  });
  server.patch('/api/v1/operator-console/controls/:id', async (request) => {
    const { id } = operatorConsoleControlParamsSchema.parse(request.params);
    const mutation = await catalog.patchControlWithResult(id, request.body ?? {});
    const descriptor = mutation.control.descriptor;
    if (mutation.changed && descriptor.auditAction) {
      await deps.operations.auditOperatorConsoleControlChange({
        auditAction: descriptor.auditAction,
        controlId: descriptor.id,
        plane: descriptor.plane,
        storageKind: descriptor.storage.kind,
        clear: mutation.auditContext.clear,
        sensitive: descriptor.sensitivity.sensitive,
        ...(mutation.auditContext.runtimeBindingId
          ? { runtimeBindingId: mutation.auditContext.runtimeBindingId }
          : {}),
        ...(mutation.auditContext.scopeId ? { scopeId: mutation.auditContext.scopeId } : {})
      });
    }
    return mutation.control;
  });

  server.get('/api/v1/auth/status', async () => deps.auth.authStatus());
  server.post('/api/v1/auth/session', async (request, reply) => {
    const body = parseAuthSessionBody(request.body);
    const sessionId = deps.auth.createSession(body.token);
    deps.auth.setSessionCookie(reply, sessionId);
    return { ok: true };
  });
  server.delete('/api/v1/auth/session', async (request, reply) => {
    deps.auth.logout(request);
    deps.auth.clearSessionCookie(reply);
    return { ok: true };
  });
  server.post('/api/v1/operator-console/actions/:actionId', async (request) => {
    const { actionId } = operatorConsoleActionParamsSchema.parse(request.params);
    const action = catalog.getActionDescriptor(actionId);
    if (action?.plane === 'docker-lifecycle-action') {
      catalog.executeDockerLifecycleAction(actionId, request.body ?? {});
      if (actionId === 'compose.bot.start' || actionId === 'compose.bot.stop' || actionId === 'compose.bot.restart') {
        const envFile = await selectedLifecycleEnvFile(deps.accountRuntimes, request.body);
        if (actionId === 'compose.bot.start') {
          await deps.accountRuntimes.startBot(envFile);
        } else if (actionId === 'compose.bot.stop') {
          await deps.accountRuntimes.stopBot(envFile);
        } else {
          await deps.accountRuntimes.restartBot(envFile);
        }
        return deps.accountRuntimes.runtimeState(envFile);
      }
      return catalog.executeDockerLifecycleAction(actionId, request.body ?? {});
    }
    return deps.operations.executeOperatorConsoleAction(actionId, request.body ?? {});
  });

  deps.registry.registerRoutes(server, {
    config: deps.config,
    accountRuntimes: deps.accountRuntimes,
    operations: deps.operations,
    tailscale,
    whatsappLinks,
    whatsappWeb,
    notifications: deps.notifications
  });

  server.get('/', (_request, reply) => sendStatic(reply, staticRoot, 'index.html', { spaFallback: false }));
  server.get('/*', (request, reply) => {
    const params = request.params as { '*': string | undefined };
    return sendStatic(reply, staticRoot, params['*'] || 'index.html', { spaFallback: true });
  });

  return server;
}

interface OperatorConsoleFrontendBuildMetadata {
  buildId: string | null;
}

function readFrontendBuildMetadata(root: string): OperatorConsoleFrontendBuildMetadata {
  const filePath = path.join(root, FRONTEND_BUILD_METADATA_FILE);
  if (!existsSync(filePath)) {
    return { buildId: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { buildId?: unknown };
    const buildId = typeof parsed.buildId === 'string' ? parsed.buildId.trim() : '';
    return { buildId: buildId || null };
  } catch {
    return { buildId: null };
  }
}

function frontendStatusForRequest(metadata: OperatorConsoleFrontendBuildMetadata, request: FastifyRequest): OperatorConsoleFrontendStatus {
  const requestedBuildId = requestHeaderValue(request, FRONTEND_BUILD_REQUEST_HEADER);
  return {
    buildId: metadata.buildId,
    stale: Boolean(metadata.buildId && requestedBuildId && requestedBuildId !== metadata.buildId)
  };
}

function requestHeaderValue(request: FastifyRequest, name: string): string {
  const value = request.headers[name];
  if (Array.isArray(value)) {
    return value[0]?.trim() ?? '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

function parseAuthSessionBody(body: unknown): z.infer<typeof authSessionSchema> {
  if (typeof body === 'string') {
    try {
      return authSessionSchema.parse(JSON.parse(body));
    } catch {
      return authSessionSchema.parse(Object.fromEntries(new URLSearchParams(body)));
    }
  }
  return authSessionSchema.parse(body);
}

function controlRequiresRuntime(control: ControlDescriptor): boolean {
  return control.storage.kind === 'runtime-binding-config' ||
    control.storage.kind === 'runtime-setting' ||
    control.storage.kind === 'plugin-scope-config';
}

function isEventsCalendarSubscriptionRequest(url: string): boolean {
  return /^\/api\/v1\/plugins\/official\.community-events\/calendar\/[^/?]+\/[^/?]+\/[^/?]+\.ics(?:\?|$)/.test(url);
}

async function selectedLifecycleEnvFile(accountRuntimes: OperatorConsoleAccountRuntimeService, body: unknown): Promise<string> {
  const requested = operatorConsoleActionBodySchema.parse(body ?? {}).envFile;
  if (requested) {
    return requested;
  }
  const state = await accountRuntimes.launcherState();
  const envFile = state.selectedEnvFile || state.selectedRuntime?.envFile || state.runtimes[0]?.envFile;
  if (!envFile) {
    throw Object.assign(new Error('No bot runtime config is available.'), { statusCode: 404 });
  }
  return envFile;
}

function sendStatic(reply: FastifyReply, root: string, asset: string, options: { spaFallback: boolean }): FastifyReply {
  const filePath = resolveStaticAsset(root, asset, options.spaFallback);
  if (!filePath) {
    return reply.code(404).send('Not found');
  }
  const body = readFileSync(filePath);
  reply.header('Cache-Control', 'no-store');
  reply.header('Content-Length', body.length);
  reply.type(contentType(filePath));
  return reply.send(body);
}

function resolveStaticAsset(root: string, asset: string, spaFallback: boolean): string | null {
  const normalizedRoot = path.resolve(root);
  const requested = path.resolve(normalizedRoot, asset);
  const insideRoot = requested === normalizedRoot || requested.startsWith(`${normalizedRoot}${path.sep}`);
  if (!insideRoot) {
    return null;
  }
  if (existsSync(requested) && statSync(requested).isFile()) {
    return requested;
  }
  const indexPath = path.join(normalizedRoot, 'index.html');
  if (spaFallback && existsSync(indexPath)) {
    return indexPath;
  }
  return null;
}

function contentType(asset: string): string {
  if (asset.endsWith('.html')) {
    return 'text/html; charset=utf-8';
  }
  if (asset.endsWith('.css')) {
    return 'text/css; charset=utf-8';
  }
  if (asset.endsWith('.js')) {
    return 'text/javascript; charset=utf-8';
  }
  if (asset.endsWith('.svg')) {
    return 'image/svg+xml';
  }
  if (asset.endsWith('.png')) {
    return 'image/png';
  }
  if (asset.endsWith('.ico')) {
    return 'image/x-icon';
  }
  if (asset.endsWith('.webp')) {
    return 'image/webp';
  }
  if (asset.endsWith('.map')) {
    return 'application/json; charset=utf-8';
  }
  if (asset.endsWith('.json')) {
    return 'application/json; charset=utf-8';
  }
  return 'application/octet-stream';
}

function assertTrustedOrigin(request: FastifyRequest, config: OperatorConsoleConfig): void {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
    return;
  }
  const origin = request.headers.origin;
  if (!origin) {
    return;
  }
  if (!config.allowedOrigins.includes(origin)) {
    throw new Error(`Untrusted request origin: ${origin}`);
  }
}
