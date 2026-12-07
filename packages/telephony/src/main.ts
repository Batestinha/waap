import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { carrierIdSchema, carrierRuleBodySchema, numberSchema, TELEPHONY_SOCKET_NAME } from '../../telephony-protocol/src';
import { openSerialPort } from './at';
import { LpacEuicc } from './euicc';
import { createTelephonyServer, listen } from './server';
import { DEFAULT_CONFIG, TelephonyService } from './service';
import { StateStore } from './store';

/**
 * The telephony sidecar. Configuration comes only from the environment:
 *   TELEPHONY_AT_DEVICE        the modem's AT port (default /dev/wabp-modem/at, a udev symlink)
 *   TELEPHONY_APDU             lpac's APDU backend: qmi (default) or at
 *   TELEPHONY_APDU_DEVICE      the device that backend opens (default /dev/wabp-modem/qmi)
 *   TELEPHONY_LPAC             the lpac binary (default /usr/local/bin/lpac)
 *   TELEPHONY_STATE            persistent directory: state.json and journal.log
 *   TELEPHONY_RUN              runtime directory holding only the socket (shared with the console)
 *   TELEPHONY_SEEDS            the image's seed carrier rules (default /app/carriers.seed.json)
 *   TELEPHONY_RETENTION_TARGET the answering number `configured-default` targets call, E.164 without +
 *   TELEPHONY_REVISION         the component revision this image was built from
 */
function config() {
  const env = process.env;
  const target = env.TELEPHONY_RETENTION_TARGET?.trim() || null;
  if (target !== null && !numberSchema.safeParse(target).success) throw new Error('TELEPHONY_RETENTION_TARGET is not an E.164 number without +.');
  return {
    atDevice: env.TELEPHONY_AT_DEVICE ?? '/dev/wabp-modem/at',
    apdu: env.TELEPHONY_APDU ?? 'qmi',
    apduDevice: env.TELEPHONY_APDU_DEVICE ?? '/dev/wabp-modem/qmi',
    lpac: env.TELEPHONY_LPAC ?? '/usr/local/bin/lpac',
    state: env.TELEPHONY_STATE ?? '/var/lib/wabp-telephony',
    run: env.TELEPHONY_RUN ?? '/run/wabp-telephony',
    seeds: env.TELEPHONY_SEEDS ?? '/app/carriers.seed.json',
    retentionTarget: target,
    revision: env.TELEPHONY_REVISION ?? 'dev'
  };
}

const seedFileSchema = z.object({ carriers: z.record(carrierIdSchema, carrierRuleBodySchema) }).strict();

async function main(): Promise<void> {
  const c = config();
  mkdirSync(c.state, { recursive: true, mode: 0o700 });
  mkdirSync(c.run, { recursive: true, mode: 0o750 });
  const seeds = seedFileSchema.parse(JSON.parse(readFileSync(c.seeds, 'utf8'))).carriers;
  const store = new StateStore(join(c.state, 'state.json'), join(c.state, 'journal.log'));
  const euicc = new LpacEuicc({ binary: c.lpac, apdu: c.apdu, device: c.apdu === 'at' ? c.atDevice : c.apduDevice });
  const service = new TelephonyService(store, euicc, () => openSerialPort(c.atDevice), { ...DEFAULT_CONFIG, revision: c.revision, retentionTarget: c.retentionTarget });
  const server = createTelephonyServer(service);
  await listen(server, join(c.run, TELEPHONY_SOCKET_NAME));
  store.journal('start', 'listening', `revision ${c.revision}`);
  // The socket answers while the modem connects: the console sees "modem missing" rather than nothing.
  await service.start(seeds);
  const stop = () => {
    server.close();
    service.stop();
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(`telephony: ${(error as Error).message}`);
  process.exit(1);
});
