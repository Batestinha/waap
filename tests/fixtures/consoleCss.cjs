// The console stylesheet (Tailwind, the @topomare/ui kit and styles.css) for esbuild-bundled fixtures; see scripts/console-css.mjs.
const { execFileSync } = require('node:child_process');

exports.consoleCss = () => execFileSync(process.execPath, ['scripts/console-css.mjs'], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
