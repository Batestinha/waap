import path from 'node:path';
import { vi } from 'vitest';
import { z } from 'zod';
import type { PluginConsoleContext } from '../packages/plugin-sdk/src/console-operations';
import { UnitResolver } from '../src/platform/governance/units/unitResolver';
import { PluginStoreService } from '../src/platform/operatorConsole/pluginStoreService';
import { plannerManifest } from './fixtures/profileContract';

export function consoleUnitFixture() {
  return {
    findFirst: vi.fn(async ({ where }) => ['scope-1', 'scope-empty'].includes(where.id) ? { id: where.id } : null),
    findUnique: vi.fn(async () => ({ kind: 'COMMUNITY', rootChatId: 'community@g.us', name: 'Community' }))
  };
}

const target = z.object({ unitId: z.string(), eventId: z.string() });
const id = (name: string) => 'fixture.planner.' + name;
const operations = ['terminate', 'calendarHintReplay', 'adopt', 'export'];
function registerConsoleOperations(ctx: PluginConsoleContext) {
  return [
    { operationId: id('terminate'), async handler(input: unknown) {
      const { unitId, eventId, reason } = target.extend({ reason: z.string() }).parse(input);
      const result = await ctx.executeRuntimeAction(id('terminate'), { unitId, eventId, actorWid: ctx.actorWid(), reason });
      return { unitId, eventId, runtimeBindingId: ctx.runtimeBindingId, result };
    } },
    { operationId: id('calendarHintReplay'), async handler(input: unknown) {
      const params = target.parse(input);
      const result = z.object({ status: z.string(), deliveryKey: z.string() }).parse(
        await ctx.executeRuntimeAction(id('calendarHintReplay'), params, { requireWhatsappReady: true }));
      await ctx.audit(id('replayed'), params, { ...params, resultStatus: result.status, deliveryKey: result.deliveryKey });
      return { ...params, runtimeBindingId: ctx.runtimeBindingId, ...result };
    } },
    { operationId: id('adopt'), async handler(input: unknown) {
      const params = target.extend({ mode: z.string(), profileId: z.string(), subgroupChatId: z.string() }).parse(input);
      const result = await ctx.executeRuntimeAction(id('adopt'), { ...params, actorIdentityId: await ctx.actorIdentityId() });
      await ctx.audit(id('adopted'), params, { eventId: params.eventId });
      return result;
    } },
    { operationId: id('export'), async handler(input: unknown) {
      const { unitId, chatId, formats } = z.object({ unitId: z.string(), chatId: z.string(),
        formats: z.array(z.enum(['html', 'pdf'])) }).parse(input);
      const results = [];
      for (const format of formats) {
        results.push(await ctx.archive!.exportChatSet({ unitId, chatId, format, since: new Date(0),
          overflowStrategy: 'truncate_oldest', maxBytes: Number.MAX_SAFE_INTEGER }));
      }
      return results;
    } }
  ];
}

// Only the plugin boundary is synthetic. Authorization, runtime choice, archive coverage and audit are live host code.
export function installEventsConsoleFixture() {
  vi.spyOn(UnitResolver.prototype, 'profileForUnit').mockImplementation(async unitId => unitId);
  const manifest = {
    ...plannerManifest,
    consoleOperations: operations.map(name => ({ operationId: id(name), authorization: 'operator',
      description: name, access: name === 'export' ? 'read' : 'mutation' })),
    externalActions: operations.slice(0, 3).map(name => ({ actionId: id(name), access: 'mutation' }))
  };
  vi.spyOn(PluginStoreService.prototype, 'consolePlugin').mockImplementation(async pluginId =>
    pluginId === manifest.pluginId ? {
      source: { plugin: { manifest, registerConsoleOperations }, packageDir: path.resolve('tests/fixtures') },
      manager: { dataHomeFor: () => undefined }
    } as never : undefined);
}
