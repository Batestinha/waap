import { parseIncomingMessage } from './commandParser';
import type { CommandRouter } from './commandRouter';
import { dispatchCommandResponse } from './responseDispatcher';
import type { NormalizedMessage, TransportAdapter } from '../wa/transportTypes';

export interface ActiveFlowLookup {
  hasActiveFlow(message: NormalizedMessage): Promise<boolean>;
  handleFlowInput(message: NormalizedMessage, input: string): Promise<void>;
}

export async function routeReplyOrCommand(input: {
  message: NormalizedMessage;
  commandRouter: CommandRouter;
  flowLookup?: ActiveFlowLookup;
  transport: TransportAdapter;
  scopeId?: string | undefined;
}): Promise<void> {
  const hasActiveFlow = (await input.flowLookup?.hasActiveFlow(input.message)) ?? false;
  const parsed = parseIncomingMessage(input.message, { hasActiveFlow });

  if (parsed.type === 'flow_input') {
    await input.flowLookup?.handleFlowInput(input.message, parsed.input);
    return;
  }

  if (parsed.type !== 'command') {
    return;
  }

  const result = await input.commandRouter.route({
    message: input.message,
    command: parsed.command,
    transport: input.transport,
    scopeId: input.scopeId
  });

  await dispatchCommandResponse({
    message: input.message,
    metadata: result.metadata,
    response: result.response,
    transport: input.transport
  });
}
