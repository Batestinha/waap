import http from 'node:http';
import { constants, existsSync } from 'node:fs';
import { access } from 'node:fs/promises';

// The camera is optional (docker-compose.camera.yml), but a mapped one must be usable.
if (existsSync('/dev/video71')) await access('/dev/video71', constants.R_OK | constants.W_OK);
const req = http.get({ socketPath: process.env.WABP_WEB_RUNTIME_SOCKET, path: '/health', signal: AbortSignal.timeout(2500) }, res => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.on('error', () => { process.exitCode = 1; });
