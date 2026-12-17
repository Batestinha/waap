const { webCompatibilitySuites, runWebCompatibilitySuite } = require('/qa/dist/src/platform/webCompatibility/suites.js');

const browserSuites = [
  'compact layout', 'touch', 'files and clipboard', 'workspace',
  'Back navigation', 'keyboard', 'authenticated Chromium viewer'
];

async function qualify() {
  const suites = browserSuites.map(name => {
    const args = webCompatibilitySuites[name];
    if (!args) throw new Error('Missing browser suite: ' + name);
    return [name, args];
  });
  suites.push(['viewer engine in the runtime', ['scripts/run-whatsapp-web-runtime.cjs', '--journey', '--protocol']]);
  if (process.argv.includes('--primary')) {
    suites.push(['Primary VP8 capture', ['scripts/tests/primary-video-fixture.mjs']]);
  }

  for (const [name, args] of suites) {
    const signal = new AbortController().signal;
    let result = await runWebCompatibilitySuite(args, signal);
    if (!result.ok) result = await runWebCompatibilitySuite(args, signal);
    console.log(result.ok ? 'passed' : 'FAILED', name, result.output);
    if (!result.ok) process.exitCode = 1;
  }
}

qualify().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
