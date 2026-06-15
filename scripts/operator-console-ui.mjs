#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const executable = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
const child = spawn(path.join(repoRoot, 'node_modules', '.bin', executable), ['src/platform/operatorConsole/main.ts'], {
  cwd: repoRoot,
  env: process.env,
  stdio: 'inherit'
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 0;
});

child.on('error', (error) => {
  console.error(`Failed to start operator console: ${error.message}`);
  process.exitCode = 1;
});
