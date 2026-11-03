import { assistantErrorDetails } from '../nlAssistant/diagnostics';

const MAX_MESSAGE_CHARACTERS = 500;

/** pino only serializes Error objects under `err`, so `{ error }` logs as `{}`.
 * Assistant failures stay summarised: provider responses can hold prompts or secrets. */
export function loggableError(error: unknown): { name: string; message: string; httpStatus?: number } {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error).slice(0, MAX_MESSAGE_CHARACTERS) };
  if (/assistant/i.test(error.message) || /assistant/i.test(error.name)) return assistantErrorDetails(error);
  return { name: error.name, message: error.message.slice(0, MAX_MESSAGE_CHARACTERS) };
}
