import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

export type AccountAdapter = (server: FastifyInstance, services: Readonly<Record<string, unknown>>) => void;
export interface AccountDeployment {
  pluginSha256: string;
  register: AccountAdapter;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const descriptor = z.object({ version:z.literal(1), adapterSha256:digest, pluginSha256:digest }).strict();

// Fixed image layer only. No package, operator setting or database row selects executable code.
export function loadAccountDeployment(expected: string): AccountDeployment {
  const root = '/opt/wabp-deployment/account-delivery';
  const read = (file:string, hash:string) => {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o022) ||
        stat.size > 256 * 1024 || realpathSync(file) !== file) throw new Error('Unsafe deployment component');
    const data = readFileSync(file);
    if (createHash('sha256').update(data).digest('hex') !== digest.parse(hash))
      throw new Error('Account deployment pin mismatch');
    return data;
  };
  for (const dir of ['/opt','/opt/wabp-deployment',root]) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('Unsafe deployment directory');
  }
  const plan = descriptor.parse(JSON.parse(read(root + '/manifest.json', expected).toString('utf8')));
  const path = root + '/adapter.cjs';
  read(path, plan.adapterSha256);
  const register: unknown = createRequire(path)(path);
  if (typeof register !== 'function') throw new Error('Invalid account adapter');
  return { register:register as AccountAdapter, pluginSha256:plan.pluginSha256 };
}
