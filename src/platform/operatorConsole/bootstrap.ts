import { loadOperatorConsoleSelectedEnv } from './envFile';

loadOperatorConsoleSelectedEnv(process.cwd(), process.env);

void import('./main').catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
