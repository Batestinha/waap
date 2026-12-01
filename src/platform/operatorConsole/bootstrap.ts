import { ensureInstanceBotAdminToken, ensureInstanceSecretKey } from '../config/instanceSecret';
import { loadOperatorConsoleSelectedEnv } from './envFile';

loadOperatorConsoleSelectedEnv(process.env.WABP_RUNTIME_CONFIG_ROOT || process.cwd(), process.env);
// Before any module loads the configuration: a standalone installation's key file must exist first.
ensureInstanceSecretKey(process.env);
ensureInstanceBotAdminToken(process.env);

void import('./main').catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
