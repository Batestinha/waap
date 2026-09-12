import { z } from 'zod';
import type { PluginRuntimeContext } from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import { writePublishAndRecordScopeCalendar } from '../../plugins/official/community-events/calendarStatus';
import { parseEventsConfig } from '../../plugins/official/community-events/config';
import { eventsDatabase } from '../../plugins/official/community-events/store';

const requestSchema = z.object({
  scopeId: z.string().trim().min(1),
  calendarId: z.string().trim().min(1)
}).strict();

export async function publishEventCalendarFromOperator(input: {
  context: PluginRuntimeContext;
  request: unknown;
}) {
  const request = requestSchema.parse(input.request);
  const { context } = input;
  if (!(await context.enabledFor(request.scopeId))) {
    throw new Error('Community events is not enabled for this scope.');
  }
  const config = parseEventsConfig(await context.configFor(request.scopeId));
  if (!config.enabled) {
    throw new Error('Community events is not enabled for this scope.');
  }
  return writePublishAndRecordScopeCalendar({
    appConfig: context.config,
    db: eventsDatabase(context.databases),
    config,
    ...request,
    services: context.services
  });
}
