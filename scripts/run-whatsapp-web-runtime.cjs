// Keep the synthetic journey independent of any configured account or secret.
const { spawnSync } = require('node:child_process');
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || require('node:os').tmpdir(),
  NODE_ENV: 'test', BOT_ENV_FILE: '/dev/null', GOMAXPROCS: '2',
  WHATSAPP_ACCOUNT_ID: 'fixture', WHATSAPP_SESSION_ID: 'fixture', RUNTIME_BINDING_ID: 'fixture',
  SECRET_ENCRYPTION_KEY: '0'.repeat(64), DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/fixture',
  REDIS_URL: 'redis://127.0.0.1:1', PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
  NODE_OPTIONS: '--max-old-space-size=800'
};
if (process.env.WABP_WEB_QA_TURN_CONFIG) env.WABP_WEB_QA_TURN_CONFIG = process.env.WABP_WEB_QA_TURN_CONFIG;
if (process.env.WABP_WEB_QA_WORKDIR) env.WABP_WEB_QA_WORKDIR = process.env.WABP_WEB_QA_WORKDIR;
for (const name of ['GST_PLUGIN_PATH', 'GST_REGISTRY']) {
  if (process.env[name]) env[name] = process.env[name];
}
const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/test-whatsapp-web-runtime.ts', ...process.argv.slice(2)], { stdio: 'inherit', env });
process.exitCode = result.status ?? 1;
