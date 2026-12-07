const MAX_MESSAGE_CHARACTERS = 500;

/** pino only serializes Error objects under `err`, so `{ error }` logs as `{}`.
 * Assistant failures stay summarised: provider responses can hold prompts or secrets. */
export function loggableError(error: unknown): { name: string; message: string; httpStatus?: number } {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error).slice(0, MAX_MESSAGE_CHARACTERS) };
  if (/assistant/i.test(error.message) || /assistant/i.test(error.name)) return assistantErrorDetails(error);
  return { name: error.name, message: error.message.slice(0, MAX_MESSAGE_CHARACTERS) };
}

/** Safe diagnostics: provider error bodies can contain prompts or secrets. */
export function assistantErrorDetails(error: unknown): { name: string; message: string; httpStatus?: number } {
  const message = error instanceof Error ? error.message : '';
  const status = /assistant request failed with (\d{3})\b/.exec(message);
  return {
    name: error instanceof Error && /^[\w.-]{1,80}$/.test(error.name) ? error.name : 'Error',
    message: message === 'Assistant model turn timed out' ? message
      : status ? `Assistant provider returned HTTP ${status[1]}` : 'Assistant operation failed',
    ...(status ? { httpStatus: Number(status[1]) } : {})
  };
}
