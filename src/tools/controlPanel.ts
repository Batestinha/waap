import { existsSync, mkdirSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { loadControlPanelConfig } from '../core/controlPanel/config';
import { ControlPanelAuth } from '../core/controlPanel/auth';
import { ControlPanelInstanceService } from '../core/controlPanel/instanceService';
import { ControlPanelOperationsService } from '../core/controlPanel/operationsService';
import { createControlPanelServer } from '../core/controlPanel/server';
import { ControlPanelModuleRegistry } from '../core/controlPanel/moduleRegistry';
import { createDefaultControlPanelModules } from '../core/controlPanel/defaultModules';
import { loadSelectedEnv, readEnvMap, resolveEnvPath, resolveInstanceMetadata, safeFileComponent } from '../core/controlPanel/envFile';
import { sendSignalToPid } from '../core/controlPanel/processUtils';
import { prisma } from '../db/prisma';

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  loadSelectedEnv(repoRoot, process.env);
  const config = loadControlPanelConfig({ repoRoot, env: process.env });
  const auth = new ControlPanelAuth(config);
  const instances = new ControlPanelInstanceService(config);
  const operations = new ControlPanelOperationsService(prisma);
  const registry = new ControlPanelModuleRegistry(createDefaultControlPanelModules());
  const server = createControlPanelServer({ config, auth, instances, operations, registry });

  await server.listen({ host: config.host, port: config.port });
  const url = auth.loginUrl();
  instances.appendLauncherLog(`Control panel: ${url}`);
  console.log(`Control panel: ${url}`);
  if (config.remoteEnabled) {
    console.log('Remote mode is enabled. Keep this bound to a private VPN/interface; do not expose it publicly.');
  }

  const browser = config.openBrowser ? openBrowser(url, repoRoot) : null;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    stopChild(browser, 'browser');
    await instances.shutdown();
    await server.close();
    await prisma.$disconnect();
  };

  process.once('SIGINT', () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown().finally(() => process.exit(0));
  });
}

function openBrowser(targetUrl: string, repoRoot: string): ChildProcess | null {
  const commandSpec = resolveBrowserCommand(targetUrl, repoRoot);
  const opener = spawn(commandSpec.command, commandSpec.args, {
    detached: process.platform !== 'win32',
    stdio: 'ignore'
  });
  opener.on('error', (error) => {
    console.error(`Open ${targetUrl} in a browser. Failed to launch ${commandSpec.display}: ${error.message}`);
  });
  return opener;
}

function resolveBrowserCommand(targetUrl: string, repoRoot: string): { command: string; args: string[]; display: string } {
  const envPath = resolveEnvPath(repoRoot, process.env);
  const envMap = readEnvMap(envPath, path.join(repoRoot, '.env.example'));
  const metadata = resolveInstanceMetadata({ repoRoot, env: process.env, envMap });
  const browserEnv = process.env.BOT_SETTINGS_BROWSER || process.env.BROWSER;
  if (browserEnv) {
    const [command, ...args] = splitCommand(browserEnv);
    if (command) {
      return { command, args: [...args, targetUrl], display: browserEnv };
    }
  }
  if (process.platform === 'darwin') {
    return { command: 'open', args: ['-W', targetUrl], display: 'open -W' };
  }
  if (process.platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'start', '/wait', '', targetUrl], display: 'cmd /c start /wait' };
  }

  const profileDir = path.join(repoRoot, 'tmp', 'control-panel-browser-profiles', safeFileComponent(metadata.botInstanceId));
  mkdirSync(profileDir, { recursive: true });
  for (const command of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser']) {
    if (commandExists(command)) {
      return {
        command,
        args: [`--user-data-dir=${profileDir}`, `--app=${targetUrl}`],
        display: `${command} --app`
      };
    }
  }
  if (commandExists('firefox')) {
    return { command: 'firefox', args: ['--new-window', targetUrl], display: 'firefox --new-window' };
  }
  return { command: 'xdg-open', args: [targetUrl], display: 'xdg-open' };
}

function splitCommand(commandLine: string): string[] {
  const matches = commandLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  return matches.map((part) => part.replace(/^(['"])(.*)\1$/, '$2'));
}

function commandExists(command: string): boolean {
  if (command.includes(path.sep)) {
    return existsSync(command);
  }
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (directory && existsSync(path.join(directory, command))) {
      return true;
    }
  }
  return false;
}

function stopChild(child: ChildProcess | null, label: string): void {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    sendSignalToPid(child.pid, 'SIGTERM');
  } catch (error) {
    console.error(`Failed to stop ${label} process ${child.pid}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
