import { createInterface } from 'node:readline';
import { prisma } from '../db/prisma';
import { LocalAccountStore, normalizeUsername, validateNewCredentials } from './localAccounts';

/**
 * Recovery for the built-in console sign-in, run inside the console container:
 *   docker compose exec operator-console node dist/src/platform/operatorConsole/localAccountCli.js reset-password <username>
 * The new password is read from standard input (never from the command line);
 * every session of the account is signed out.
 */
async function main(): Promise<void> {
  const [command, rawUsername] = process.argv.slice(2);
  if (command !== 'reset-password' || !rawUsername) {
    throw new Error('Usage: localAccountCli.js reset-password <username>   (new password on standard input)');
  }
  const store = new LocalAccountStore(prisma);
  const username = normalizeUsername(rawUsername);
  const account = await store.findAccount(username);
  if (!account) throw new Error(`No console account named "${username}".`);
  if (account.externalIssuer) throw new Error(`"${username}" signs in through ${account.externalIssuer}; change the password there.`);
  const password = await readPassword();
  const problem = validateNewCredentials(username, password);
  if (problem) throw new Error(problem);
  await store.setPassword(account.id, password);
  process.stdout.write(`Password of "${username}" changed; its sessions were signed out.\n`);
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write('New password: ');
  const lines = createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    lines.close();
    return line.replace(/\r$/, '');
  }
  return '';
}

if (require.main === module) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
