import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PRIMARY_DEVICE_SOCKET_NAME } from '../../primary-device-protocol/src';
import { Adb } from './adb';
import { GraphicsWatch } from './graphics';
import { Inventory } from './inventory';
import { createPrimaryDeviceServer, listen } from './server';
import { PrimaryDeviceService } from './service';
import { Ui } from './ui';
import { AndroidViewerFiles } from './viewerFiles';
import { AndroidViewerNavigation } from './viewerNavigation';
import { Viewport, ViewportBridge } from './viewport';
import { WhatsAppJourneys } from './whatsapp';

/**
 * The primary-device sidecar. Configuration comes only from the environment:
 *   PRIMARY_DEVICE_SERIAL         host:port of the device's adbd (default 10.254.240.112:5555)
 *   PRIMARY_DEVICE_ANDROID_USERS  Android users that hold WhatsApp, e.g. "0,10"
 *   PRIMARY_DEVICE_BUSINESS_USERS optional first guess at the Android users with WhatsApp Business, e.g. "0,10",
 *                                 for a sidecar that has not read the device yet: each hello reads which apps
 *                                 every user has, and the console's placement policy picks the slots
 *   PRIMARY_DEVICE_STATE          persistent directory: adb key, inventory, journal
 *   PRIMARY_DEVICE_RUN            runtime directory holding only the socket (shared with the console)
 *   PRIMARY_DEVICE_ADB_SOCKET     adb's private server socket, never in the shared directory: whoever
 *                                 reaches it drives the device past every check here
 *   PRIMARY_DEVICE_HELPER         the accessibility helper jar
 *   PRIMARY_DEVICE_REVISION       the component revision this image was built from
 *   PRIMARY_DEVICE_DISPLAY        WIDTHxHEIGHT of the device display as Weston starts it, which the device's
 *                                 steps expect; a viewer's size is undone before each (default 720x1600)
 *   PRIMARY_DEVICE_VIEWPORT_SOCKET the host's viewport bridge (host/viewport); the viewport is
 *                                 unavailable while it is absent (default /run/wabp-primary-viewport/viewport.sock)
 */
function config() {
  const env = process.env;
  const users = (env.PRIMARY_DEVICE_ANDROID_USERS ?? '0').split(',').map((u) => Number(u.trim()));
  if (!users.length || users.some((u) => !Number.isInteger(u) || u < 0 || u > 999)) throw new Error('PRIMARY_DEVICE_ANDROID_USERS is not a list of Android user ids.');
  const businessUsers = (env.PRIMARY_DEVICE_BUSINESS_USERS ?? '').split(',').filter((u) => u.trim()).map((u) => Number(u.trim()));
  if (businessUsers.some((u) => !users.includes(u))) throw new Error('PRIMARY_DEVICE_BUSINESS_USERS must be among PRIMARY_DEVICE_ANDROID_USERS.');
  const [width, height] = (env.PRIMARY_DEVICE_DISPLAY ?? '720x1600').split('x').map(Number);
  if (!width || !height) throw new Error('PRIMARY_DEVICE_DISPLAY must look like 720x1600.');
  const run = env.PRIMARY_DEVICE_RUN ?? '/run/wabp-primary-device';
  const adbSocket = env.PRIMARY_DEVICE_ADB_SOCKET ?? '/tmp/wabp-primary-device-adb.sock';
  if (adbSocket.startsWith(`${run}/`)) throw new Error('PRIMARY_DEVICE_ADB_SOCKET must not be in the shared directory.');
  return {
    serial: env.PRIMARY_DEVICE_SERIAL ?? '10.254.240.112:5555',
    users,
    businessUsers,
    state: env.PRIMARY_DEVICE_STATE ?? '/var/lib/wabp-primary-device',
    run,
    helper: env.PRIMARY_DEVICE_HELPER ?? '/app/ui-helper.jar',
    revision: env.PRIMARY_DEVICE_REVISION ?? 'dev',
    adb: env.PRIMARY_DEVICE_ADB ?? 'adb',
    adbSocket,
    display: { width, height },
    viewportSocket: env.PRIMARY_DEVICE_VIEWPORT_SOCKET ?? '/run/wabp-primary-viewport/viewport.sock'
  };
}

async function main(): Promise<void> {
  const c = config();
  const androidHome = join(c.state, 'android');
  mkdirSync(androidHome, { recursive: true, mode: 0o700 });
  mkdirSync(c.run, { recursive: true, mode: 0o750 });
  const adb = new Adb({ binary: c.adb, serial: c.serial, androidHome, serverSocket: c.adbSocket });
  const ui = new Ui(adb, c.helper, `/data/local/tmp/wabp-primary-device-${c.revision.replace(/[^\w.-]/g, '').slice(0, 24)}.jar`);
  const journeys = new WhatsAppJourneys(ui, c.display, (line) => service.journal('journey', 'note', line));
  const inventory = new Inventory(join(c.state, 'inventory.json'), c.users, c.businessUsers);
  const service: PrimaryDeviceService = new PrimaryDeviceService(adb, journeys, inventory, c.revision, join(c.state, 'journal.log'));
  let viewport: Viewport | undefined;
  const bridge = new ViewportBridge(c.viewportSocket, Viewport.bridgeHandlers(() => viewport, (line) => service.journal('viewport', 'note', line)));
  const viewerFiles = process.env.PRIMARY_DEVICE_REMOTE_FILES === '1' ? new AndroidViewerFiles(adb) : undefined;
  const viewerNavigation = process.env.PRIMARY_DEVICE_REMOTE_NAVIGATION === '1' ? new AndroidViewerNavigation(adb, ui) : undefined;
  viewport = new Viewport(bridge, service, c.display, undefined, undefined, viewerFiles, viewerNavigation);
  bridge.start();
  const graphics = new GraphicsWatch(adb, (outcome, detail) => service.journal('graphics', outcome, detail), (problem) => viewport?.graphicsChanged(problem));
  graphics.start();
  const server = createPrimaryDeviceServer(service, viewport, graphics);
  await listen(server, join(c.run, PRIMARY_DEVICE_SOCKET_NAME));
  service.journal('start', 'listening', `revision ${c.revision}`);
  const stop = () => {
    graphics.stop();
    server.close();
    // A viewer's display size and density do not outlive the sidecar: the next steps (and a backup's
    // Android restart) find the display as it starts. At most a few seconds.
    void Promise.race([viewport?.shutdown(), new Promise((resolve) => setTimeout(resolve, 4_000))])
      .finally(() => {
        bridge.stop();
        void adb.run(['kill-server'], { timeoutMs: 5_000 }).finally(() => process.exit(0));
      });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(`primary-device: ${(error as Error).message}`);
  process.exit(1);
});
