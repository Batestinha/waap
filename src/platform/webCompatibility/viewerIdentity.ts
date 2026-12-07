import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { runtimeRequest } from '../operatorConsole/whatsappWebRuntime';
import { activePrivateProbeRunner } from '../transport/privateProbes';
import { PROBE_RUNNER_FEATURE } from '../../../packages/web-viewer-protocol/src';
import type { ViewerIdentity } from './report';

const helloSchema = z.object({ protocol: z.number().int().positive(), protocols: z.array(z.number().int().positive()).optional(),
  features: z.array(z.string()).optional(), revision: z.string().min(1).max(128), chromium: z.string().min(1).max(128) });
/** The driver when the viewer's own engine runs the journeys (protocol 2): the runtime revision names that code. */
export const ENGINE_DRIVER = 'viewer-engine-2';

/**
 * The web-viewer and private-probes files of ops/upstream-components.json that ship in this process. The React page is
 * left out because the live journeys do not open it. A declaration or source map never matches.
 */
const driverFiles: Array<[directory: string, name: RegExp]> = [
  ['operatorConsole', /^whatsappWeb\w*\.[jt]s$/],
  ['transport/privateProbes', /^\w+\.[jt]s$/],
  ['webCompatibility', /^(?:businessTools|chatPanels|groupInfo|panelControls|viewerEvidence|viewerLanguage|viewport)\.[jt]s$/]
];
const driverPackages = ['puppeteer', 'whatsapp-web.js'];

export function driverSources(platformRoot: string): string[] {
  return driverFiles.flatMap(([directory, name]) => {
    const files = readdirSync(path.join(platformRoot, directory)).filter(file => name.test(file)).sort();
    if (!files.length) throw new Error('Viewer driver files are missing: ' + directory);
    return files.map(file => directory + '/' + file);
  });
}

export function driverRevision(platformRoot = path.resolve(__dirname, '..')): string {
  const hash = createHash('sha256');
  for (const file of driverSources(platformRoot)) hash.update(file + '\0').update(readFileSync(path.join(platformRoot, file))).update('\0');
  for (const name of driverPackages) {
    const { version } = z.object({ version: z.string() }).parse(require(name + '/package.json'));
    hash.update(name + '@' + version + '\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/** `null` when it cannot be known: no separate runtime, a runtime older than `/hello`, or one that is down. */
export async function readViewerIdentity(): Promise<ViewerIdentity | null> {
  if (!process.env.WABP_WEB_RUNTIME_SOCKET) return null;
  try {
    const hello = helloSchema.parse(await runtimeRequest('GET', '/hello'));
    const engine = process.env.WABP_WEB_ENGINE !== 'cdp' && (hello.protocols ?? []).includes(2);
    if (!engine) return { runtime: hello.revision, chromium: hello.chromium, driver: driverRevision() };
    // An engine that runs the console's private-probe code checks new code as soon as the console runs it: a released
    // bundle, or a core release that changes the built-in code.
    const runner = (hello.features ?? []).includes(PROBE_RUNNER_FEATURE) ? (await activePrivateProbeRunner()).sha256.slice(0, 16) : null;
    return { runtime: hello.revision, chromium: hello.chromium, driver: runner ? ENGINE_DRIVER + ':' + runner : ENGINE_DRIVER };
  } catch {
    return null;
  }
}
