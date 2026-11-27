import http from 'node:http';
const req = http.get({ socketPath: process.env.WABP_WEB_RUNTIME_SOCKET, path: '/health', signal: AbortSignal.timeout(2500) }, res => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on('error', () => { process.exitCode = 1; });
