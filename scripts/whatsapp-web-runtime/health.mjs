import http from 'node:http';

const socket = process.env.WABP_WEB_RUNTIME_SOCKET;
const path = socket?.endsWith('/primary-video.sock') ? '/primary-video/health' : '/health';
const req = http.get({ socketPath: socket, path, signal: AbortSignal.timeout(2500) }, res => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on('error', () => { process.exitCode = 1; });
