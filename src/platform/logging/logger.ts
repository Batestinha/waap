import pino from 'pino';
import { loadConfig } from '../config/runtimeConfig';
import { loggableError } from './errorDetails';

export const logger = pino({
  level: loadConfig().LOG_LEVEL,
  // Core and plugins (their loggers are children of this one) log failures as `{ error }`. pino serializes only
  // `err`, and an Error has no enumerable fields, so every such line read `"error":{}` and lost its reason.
  // loggableError keeps it short and leaves provider responses out; anything that is not an Error logs as before.
  serializers: { error: (value: unknown) => value instanceof Error ? loggableError(value) : value },
  redact: [
    'DATABASE_URL',
    'REDIS_URL',
    '*.secret',
    '*.token',
    '*.password',
    '*.apiKey',
    '*.encryptedSecretRef'
  ]
});
