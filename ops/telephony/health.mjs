// Container health: the service answers on its socket. It never touches the modem, so a modem that is
// unplugged does not restart the sidecar; GET /hello reports the modem.
import { request } from 'node:http';

const socketPath = `${process.env.TELEPHONY_RUN ?? '/run/wabp-telephony'}/telephony.sock`;
const req = request({ socketPath, path: '/health', timeout: 4000 }, (res) => process.exit(res.statusCode === 200 ? 0 : 1));
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', () => process.exit(1));
req.end();
