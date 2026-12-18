// The console entry styles for esbuild-bundled fixtures. See scripts/console-css.mjs.
const { execFileSync } = require('node:child_process');

exports.consoleCss = () => execFileSync(process.execPath, ['scripts/console-css.mjs'], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
