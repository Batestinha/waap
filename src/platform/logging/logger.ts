import pino from 'pino';
import { loadConfig } from '../config/runtimeConfig';

export const logger = pino({
  level: loadConfig().LOG_LEVEL,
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
