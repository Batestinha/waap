import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const wabpRoot = path.resolve(scriptDir, '..');

function requiredRoot(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required and must point to the corresponding repository root.`);
  }
  return path.resolve(value);
}

function requiredPort(source, key, sourcePath) {
  const prefix = `${key}=`;
  const assignments = source
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).trim());

  if (assignments.length !== 1) {
    throw new Error(`${sourcePath}: expected exactly one ${key}= assignment, found ${assignments.length}.`);
  }
  const value = assignments[0];
  if (!/^\d+$/.test(value)) {
    throw new Error(`${sourcePath}: ${key} must be an unquoted decimal host port, received ${JSON.stringify(value)}.`);
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${sourcePath}: ${key}=${value} is outside the valid host-port range 1-65535.`);
  }
  return port;
}

function manifest(label, sourcePath, keys) {
  let source;
  try {
    source = readFileSync(sourcePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}: unable to read ${sourcePath}: ${detail}`);
  }
  return keys.map((key) => ({ label, key, sourcePath, port: requiredPort(source, key, sourcePath) }));
}

function checkPortPlan() {
  const topomareRoot = requiredRoot('TOPOMARE_PLATFORM_ROOT');
  const ingestRoot = requiredRoot('CLIMBING_INGEST_ROOT');
  const assignments = [
    ...manifest('WABP', path.join(wabpRoot, '.env.docker.example'), [
      'OPERATOR_CONSOLE_PORT',
      'ACCOUNT_RUNTIME_HOST_PORT'
    ]),
    ...manifest('Central runtime', path.join(topomareRoot, 'ops/platform-runtime/.env.example'), [
      'TOPOMARE_API_LOOPBACK_PORT',
      'TOPOMARE_HUB_LOOPBACK_PORT',
      'TOPOMARE_CATALOG_LOOPBACK_PORT',
      'TOPOMARE_ROCKDEV_LOOPBACK_PORT',
      'TOPOMARE_MEDIA_GATEWAY_LOOPBACK_PORT',
      'TOPOMARE_KEYCLOAK_LOOPBACK_PORT',
      'TOPOMARE_KEYCLOAK_MANAGEMENT_LOOPBACK_PORT'
    ]),
    ...manifest('Mergin production', path.join(topomareRoot, 'ops/mergin-production/.env.example'), [
      'MERGIN_HTTP_LOOPBACK_PORT'
    ]),
    ...manifest('Climbing ingest', path.join(ingestRoot, '.env.example'), [
      'API_PORT',
      'WEB_PORT'
    ])
  ];

  const byPort = new Map();
  for (const assignment of assignments) {
    const owners = byPort.get(assignment.port) ?? [];
    owners.push(assignment);
    byPort.set(assignment.port, owners);
  }
  const collisions = [...byPort.entries()].filter(([, owners]) => owners.length > 1);
  if (collisions.length > 0) {
    const detail = collisions.map(([port, owners]) => {
      const names = owners.map(({ label, key }) => `${label}.${key}`).join(', ');
      return `- ${port}: ${names}`;
    }).join('\n');
    throw new Error(`Topomare host-port collision detected:\n${detail}`);
  }

  console.log(`Topomare host-port plan is collision-free (${assignments.length} assignments).`);
}

try {
  checkPortPlan();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
