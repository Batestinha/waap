// Container health: the service answers on its socket. It never touches the device, so a device
// that is down does not restart the sidecar; GET /hello reports the device.
import { request } from 'node:http';

const socketPath = `${process.env.PRIMARY_DEVICE_RUN ?? '/run/wabp-primary-device'}/primary-device.sock`;
const req = request({ socketPath, path: '/health', timeout: 4000 }, (res) => process.exit(res.statusCode === 200 ? 0 : 1));
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', () => process.exit(1));
req.end();
