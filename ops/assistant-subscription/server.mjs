// Runs the official codex and claude clients for subscription accounts.
// Provider output is reduced to fixed failure codes; it is never logged or returned.
import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const DATA = process.env.ASSISTANT_SUBSCRIPTION_DATA_DIR ?? '/data';
const PORT = Number(process.env.ASSISTANT_SUBSCRIPTION_PORT ?? 8787);
const MAX_CONCURRENT = Number(process.env.ASSISTANT_SUBSCRIPTION_MAX_CONCURRENT ?? 4);
// Codex refuses to place its helpers under the system temporary directory.
const RUN_DIR = process.env.ASSISTANT_SUBSCRIPTION_RUN_DIR ?? tmpdir();
const LOGIN_TIMEOUT_MS = 480_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const LOGIN_HOSTS = {
  openai: new Set(['auth.openai.com']),
  anthropic: new Set(['claude.com', 'claude.ai', 'console.anthropic.com', 'platform.claude.com'])
};
const CREDENTIAL = {
  openai: { file: '.codex/auth.json', valid: (value) => value.auth_mode === 'chatgpt' && Boolean(value.tokens?.refresh_token) },
  anthropic: { file: '.claude/.credentials.json', valid: (value) => Boolean(value.claudeAiOauth?.refreshToken) }
};
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,100}$/;
// `node server.mjs --selftest` checks the installed clients and exits; it needs no token or account.
const SELFTEST = process.argv[2] === '--selftest';
const token = SELFTEST ? '' : (await readFile(process.env.ASSISTANT_SUBSCRIPTION_TOKEN_FILE, 'utf8')).trim();
if (!SELFTEST && token.length < 32) throw new Error('The assistant subscription token is too short.');

const accountTails = new Map();
const logins = new Map();
let running = 0;
const waiting = [];

class ClientFailure extends Error {
  constructor(kind, code, retryAfterSeconds) {
    super(code);
    Object.assign(this, { kind, code, retryAfterSeconds });
  }
}

function classifyFailure(output) {
  const text = output.toLowerCase();
  if (/rate.?limit|usage.?limit|hit your (usage )?limit|too many requests|status: 429|overloaded/.test(text)) {
    const reported = /try again in (\d+)\s*(s|m|h)/.exec(text);
    const seconds = reported ? Number(reported[1]) * { s: 1, m: 60, h: 3600 }[reported[2]] : undefined;
    return new ClientFailure('rate_limited', 'subscription_rate_limited', seconds);
  }
  if (/refresh.?token|token.?revoked|invalid_grant|not logged in|login required|please run .*login|unauthorized|authentication_error|oauth token/.test(text)) {
    return new ClientFailure('auth', 'subscription_signed_out');
  }
  if (/model.{0,200}(not supported|unsupported|not available|not found|does not exist)|model_not_found/.test(text)) {
    return new ClientFailure('rejected', 'subscription_model_unavailable');
  }
  return new ClientFailure('unavailable', 'subscription_client_failed');
}

function accountDirectory(id) { return path.join(DATA, 'accounts', id); }

async function storedCredential(id, provider) {
  try {
    return await readFile(path.join(accountDirectory(id), `${provider}.json`));
  } catch {
    throw new ClientFailure('auth', 'subscription_not_signed_in');
  }
}

async function storeCredential(id, provider, bytes) {
  const directory = accountDirectory(id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${provider}.${process.pid}.${Date.now()}`);
  await writeFile(temporary, bytes, { mode: 0o600 });
  await rename(temporary, path.join(directory, `${provider}.json`));
}

/** Rotating refresh tokens break if two clients refresh at once, so each account runs one call at a time. */
function serialized(id, work) {
  const previous = accountTails.get(id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  const tail = next.catch(() => undefined).finally(() => {
    if (accountTails.get(id) === tail) accountTails.delete(id);
  });
  accountTails.set(id, tail);
  return next;
}

async function withSlot(work) {
  if (running >= MAX_CONCURRENT) await new Promise((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function runClient(args, { env, cwd, stdin, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const finish = (action) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', kill);
      action();
    };
    signal.addEventListener('abort', kill, { once: true });
    if (signal.aborted) kill();
    const collect = (name) => (chunk) => {
      if (name === 'stdout') stdout += chunk; else stderr += chunk;
      if (stdout.length + stderr.length > OUTPUT_LIMIT) { kill(); finish(() => reject(new ClientFailure('unavailable', 'subscription_output_too_large'))); }
    };
    child.stdout.setEncoding('utf8').on('data', collect('stdout'));
    child.stderr.setEncoding('utf8').on('data', collect('stderr'));
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
    child.on('error', () => finish(() => reject(new ClientFailure('unavailable', 'subscription_client_missing'))));
    child.on('close', (code) => {
      kill();
      finish(() => {
        if (signal.aborted) reject(new ClientFailure('unavailable', 'timeout'));
        else if (code !== 0) reject(classifyFailure(`${stdout}\n${stderr}`));
        else resolve(stdout);
      });
    });
  });
}

function baseEnv(home) {
  return {
    PATH: process.env.PATH, HOME: home, NO_BROWSER: 'true', TERM: 'xterm', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CODEX_HOME: path.join(home, '.codex')
  };
}

const CLAUDE_EFFORT = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const CODEX_EFFORT = { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

async function complete(id, body, signal) {
  const root = await mkdtemp(path.join(RUN_DIR, 'assistant-run-'));
  try {
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    await mkdir(work, { mode: 0o700 });
    const { file } = CREDENTIAL[body.provider];
    const credentialPath = path.join(home, file);
    await mkdir(path.dirname(credentialPath), { recursive: true, mode: 0o700 });
    const stored = await storedCredential(id, body.provider);
    await writeFile(credentialPath, stored, { mode: 0o600 });
    const env = baseEnv(home);
    let text;
    try {
      if (body.provider === 'anthropic') {
        await writeFile(path.join(home, '.claude.json'), '{"hasCompletedOnboarding":true}', { mode: 0o600 });
        const out = await runClient(claudeCompleteArgs(body), { env, cwd: work, stdin: body.prompt, signal });
        const result = JSON.parse(out);
        if (result.is_error) throw classifyFailure(String(result.result ?? result.api_error_status ?? ''));
        text = result.structured_output === undefined ? String(result.result ?? '') : JSON.stringify(result.structured_output);
      } else {
        const run = codexRun(root);
        await writeFile(run.schemaFile, JSON.stringify(body.schema), { mode: 0o400 });
        await runClient(codexCompleteArgs(body, run), { env, cwd: work, stdin: `${body.system}\n\n${body.prompt}`, signal });
        text = await readFile(run.outputFile, 'utf8');
      }
    } finally {
      // A refresh can happen on a failed call too; losing it would sign the account out.
      const refreshed = await readFile(credentialPath).catch(() => undefined);
      if (refreshed && !refreshed.equals(stored)) {
        try {
          if (CREDENTIAL[body.provider].valid(JSON.parse(refreshed.toString()))) await storeCredential(id, body.provider, refreshed);
        } catch { /* a partial write keeps the stored copy */ }
      }
    }
    if (!text.trim()) throw new ClientFailure('rejected', 'subscription_empty_response');
    return { text };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function claudeCompleteArgs(body) {
  // No tools at all: group messages reach this client, and it must not act on them.
  return [
    'claude', '-p', '--model', body.model, '--output-format', 'json', '--tools', '', '--disallowedTools', 'mcp__*',
    '--strict-mcp-config', '--no-session-persistence', '--effort', CLAUDE_EFFORT[body.effort] ?? 'medium',
    '--system-prompt', body.system, '--json-schema', JSON.stringify(body.schema)
  ];
}

function codexRun(root) {
  return { root, work: path.join(root, 'work'), schemaFile: path.join(root, 'schema.json'), outputFile: path.join(root, 'output.txt') };
}

function codexCompleteArgs(body, { root, work, schemaFile, outputFile }) {
  // No shell tool and no AGENTS.md: both start Codex's sandbox helper, which lives in this run's denied directory,
  // so every run failed before reaching the account. The sandbox still has no network and cannot read this run
  // or the stored credentials, in case another tool reaches it.
  const profile = 'permissions.assistant-no-access={ extends=":read-only", filesystem={ '
    + `${JSON.stringify(root)}="deny", ${JSON.stringify(DATA)}="deny" }, network={ enabled=false } }`;
  return [
    'codex', '--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--strict-config', '--json',
    '-c', 'forced_login_method="chatgpt"', '-c', 'shell_environment_policy={ inherit="none" }',
    '-c', 'allow_login_shell=false', '-c', 'features.shell_snapshot=false', '-c', 'features.shell_tool=false',
    '-c', 'project_doc_max_bytes=0', '-c', 'default_permissions="assistant-no-access"', '-c', profile,
    '--ephemeral', '--skip-git-repo-check', '-C', work, '--output-last-message', outputFile,
    '-m', body.model, '-c', `model_reasoning_effort="${CODEX_EFFORT[body.effort] ?? 'medium'}"`,
    '--output-schema', schemaFile
  ];
}

/** Runs a client to the end and returns its exit code and output, for the self-test only. */
function collect(args, { env, cwd, stdin = '', timeoutMs = 90_000 }) {
  return new Promise((resolve) => {
    const child = spawn(args[0], args.slice(1), { env, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = '';
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    const add = (chunk) => { if (text.length < OUTPUT_LIMIT) text += chunk; };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    child.stdin.on('error', () => undefined);
    child.stdin.end(stdin);
    child.on('error', () => { clearTimeout(timer); resolve({ code: -1, text: 'client missing' }); });
    child.on('close', (code, signal) => { clearTimeout(timer); kill(); resolve({ code: signal ? -1 : code, text: text.replace(ANSI, '') }); });
  });
}

/**
 * Checks the installed clients against the exact command lines `complete` runs, with no account:
 * every long option is one the client documents, and signed out the command fails as signed out,
 * not as a usage or configuration error. Run after every client update.
 */
async function selftest() {
  const body = {
    model: 'default', effort: 'low', system: 'Reply with OK.', prompt: 'OK?',
    schema: { type: 'object', properties: { ok: { type: 'string' } }, required: ['ok'], additionalProperties: false }
  };
  const results = [];
  for (const provider of ['anthropic', 'openai']) {
    const root = await mkdtemp(path.join(RUN_DIR, 'assistant-selftest-'));
    try {
      const home = path.join(root, 'home');
      const run = codexRun(root);
      await mkdir(home, { mode: 0o700 });
      await mkdir(run.work, { mode: 0o700 });
      await writeFile(run.schemaFile, JSON.stringify(body.schema), { mode: 0o400 });
      // The same directories `complete` makes when it writes a credential, without the credential.
      await mkdir(path.dirname(path.join(home, CREDENTIAL[provider].file)), { recursive: true, mode: 0o700 });
      if (provider === 'anthropic') await writeFile(path.join(home, '.claude.json'), '{"hasCompletedOnboarding":true}', { mode: 0o600 });
      const env = baseEnv(home);
      const client = provider === 'anthropic' ? 'claude' : 'codex';
      const args = provider === 'anthropic' ? claudeCompleteArgs(body) : codexCompleteArgs(body, run);
      const helps = provider === 'anthropic' ? [['claude', '--help']] : [['codex', '--help'], ['codex', 'exec', '--help']];
      let help = '';
      for (const command of helps) help += (await collect(command, { env, cwd: run.work, timeoutMs: 30_000 })).text;
      const version = (await collect([client, '--version'], { env, cwd: run.work, timeoutMs: 30_000 })).text.trim();
      const missingOptions = args.filter((arg) => /^--[A-Za-z]/.test(arg) && !help.includes(arg));
      const signedOut = await collect(args, { env, cwd: run.work, stdin: body.prompt });
      // Claude reports a failed print-mode run as JSON with is_error, sometimes with exit code 0.
      const failed = signedOut.code !== 0 || /"is_error"\s*:\s*true/.test(signedOut.text);
      const outcome = failed ? classifyFailure(signedOut.text).code : 'succeeded';
      results.push({
        provider, version, missingOptions, signedOut: outcome,
        ...(outcome === 'subscription_signed_out' ? {} : { output: signedOut.text.trim().slice(-600) })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  const ok = results.every((result) => !result.missingOptions.length && result.signedOut === 'subscription_signed_out');
  console.log(JSON.stringify({ selftest: ok ? 'passed' : 'failed', clients: results }));
  return ok ? 0 : 1;
}

/** Asks the signed-in Codex client which models this subscription offers. */
async function listCodexModels(id, signal) {
  const root = await mkdtemp(path.join(RUN_DIR, 'assistant-models-'));
  const { file } = CREDENTIAL.openai;
  const home = path.join(root, 'home');
  const credentialPath = path.join(home, file);
  try {
    await mkdir(path.dirname(credentialPath), { recursive: true, mode: 0o700 });
    const stored = await storedCredential(id, 'openai');
    await writeFile(credentialPath, stored, { mode: 0o600 });
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], { env: baseEnv(home), cwd: home, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    signal.addEventListener('abort', kill, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        const models = [];
        let buffer = '';
        let size = 0;
        let page = 0;
        const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
        const requestPage = (cursor) => { page += 1; send({ id: page + 1, method: 'model/list', params: { limit: 100, includeHidden: false, cursor: cursor ?? null } }); };
        const handle = (message) => {
          if (message.id === 1) {
            send({ method: 'initialized', params: {} });
            requestPage();
          } else if (message.id === page + 1) {
            if (message.error) return reject(classifyFailure(JSON.stringify(message.error)));
            for (const entry of message.result?.data ?? []) {
              const efforts = Array.isArray(entry.supportedReasoningEfforts)
                ? entry.supportedReasoningEfforts.map((level) => level?.reasoningEffort).filter((level) => CODEX_EFFORT[level])
                : undefined;
              models.push({ id: String(entry.model ?? ''), label: String(entry.displayName ?? entry.model ?? ''), ...(efforts ? { efforts } : {}) });
            }
            if (message.result?.nextCursor && page < 5) requestPage(message.result.nextCursor); else resolve({ models });
          }
          return undefined;
        };
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          size += chunk.length;
          if (size > OUTPUT_LIMIT) return reject(new ClientFailure('unavailable', 'subscription_output_too_large'));
          buffer += chunk;
          for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            try { handle(JSON.parse(line)); } catch { /* not a protocol line */ }
          }
          return undefined;
        });
        child.stdin.on('error', () => undefined);
        child.on('error', () => reject(new ClientFailure('unavailable', 'subscription_client_missing')));
        child.on('close', () => reject(new ClientFailure(signal.aborted ? 'unavailable' : 'auth', signal.aborted ? 'timeout' : 'subscription_signed_out')));
        send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'wabp', title: 'WABP', version: '1.0' } } });
      });
    } finally {
      signal.removeEventListener('abort', kill);
      kill();
      const refreshed = await readFile(credentialPath).catch(() => undefined);
      if (refreshed && !refreshed.equals(stored)) {
        try {
          if (CREDENTIAL.openai.valid(JSON.parse(refreshed.toString()))) await storeCredential(id, 'openai', refreshed);
        } catch { /* a partial write keeps the stored copy */ }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function publicLogin(login) {
  return login ? { status: login.status, verificationUri: login.verificationUri ?? null, userCode: login.userCode ?? null,
    needsCode: login.needsCode ?? false, errorCode: login.errorCode ?? null, identity: login.identity ?? null } : null;
}

function endLogin(login, status, errorCode) {
  if (['succeeded', 'failed', 'cancelled'].includes(login.status)) return;
  Object.assign(login, { status, errorCode, verificationUri: undefined, userCode: undefined, needsCode: false });
  clearTimeout(login.timer);
  clearInterval(login.poll);
  try { process.kill(-login.child.pid, 'SIGKILL'); } catch { /* already gone */ }
  void rm(login.root, { recursive: true, force: true });
}

async function startLogin(id, provider) {
  const existing = logins.get(id);
  if (existing) endLogin(existing, 'cancelled');
  const root = await mkdtemp(path.join(RUN_DIR, 'assistant-login-'));
  const home = path.join(root, 'home');
  await mkdir(home, { mode: 0o700 });
  // Codex refuses to start if its home does not exist yet.
  await mkdir(path.join(home, '.codex'), { mode: 0o700 });
  const command = provider === 'openai' ? 'codex login --device-auth' : 'claude auth login';
  // Both clients expect a terminal; `script` provides one.
  const child = spawn('script', ['-qfec', command, '/dev/null'], { env: baseEnv(home), cwd: home, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const login = { status: 'running', child, root, provider };
  logins.set(id, login);
  let output = '';
  const onData = (chunk) => {
    // Output still buffered when a login ends must not reopen it.
    if (['succeeded', 'failed', 'cancelled'].includes(login.status)) return;
    output = `${output}${chunk}`.replace(ANSI, '').slice(-32768);
    for (const match of output.matchAll(/https:\/\/[^\s<>"]+/g)) {
      const uri = match[0].replace(/[).,]+$/, '');
      try {
        if (LOGIN_HOSTS[provider].has(new URL(uri).hostname)) {
          Object.assign(login, { verificationUri: uri, needsCode: provider !== 'openai', status: 'awaiting_user' });
        }
      } catch { /* an incomplete URL arrives in the next chunk */ }
    }
    if (provider === 'openai') {
      const code = /\b[A-Z0-9]{4}-[A-Z0-9]{5}\b/.exec(output);
      if (code) login.userCode = code[0];
    }
  };
  child.stdout.setEncoding('utf8').on('data', onData);
  child.stderr.setEncoding('utf8').on('data', onData);
  child.stdin.on('error', () => undefined);
  child.on('error', () => endLogin(login, 'failed', 'subscription_client_missing'));
  child.on('close', () => setTimeout(() => endLogin(login, 'failed', 'subscription_login_failed'), 2000));
  login.timer = setTimeout(() => endLogin(login, 'failed', 'subscription_login_expired'), LOGIN_TIMEOUT_MS);
  login.poll = setInterval(async () => {
    const bytes = await readFile(path.join(home, CREDENTIAL[provider].file)).catch(() => undefined);
    if (!bytes?.length || login.finishing) return;
    let value;
    try { value = JSON.parse(bytes.toString()); } catch { return; } // still being written
    if (!CREDENTIAL[provider].valid(value)) return;
    login.finishing = true;
    const identity = await signedInIdentity(home, provider, value);
    await storeCredential(id, provider, bytes);
    endLogin(login, 'succeeded');
    login.identity = identity;
  }, 500);
  return publicLogin(login);
}

/** Only what the console shows. Tokens stay in the credential file. */
async function signedInIdentity(home, provider, value) {
  if (provider === 'anthropic') {
    const config = await readFile(path.join(home, '.claude.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    return { email: config.oauthAccount?.emailAddress, planType: value.claudeAiOauth?.subscriptionType };
  }
  try {
    const claims = JSON.parse(Buffer.from(String(value.tokens.id_token).split('.')[1], 'base64url').toString());
    return { email: claims.email, planType: claims['https://api.openai.com/auth']?.chatgpt_plan_type };
  } catch {
    return {};
  }
}

function authorized(request) {
  const given = createHash('sha256').update(String(request.headers.authorization ?? '')).digest();
  return timingSafeEqual(given, createHash('sha256').update(`Bearer ${token}`).digest());
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new ClientFailure('rejected', 'subscription_request_too_large');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

const server = createServer(async (request, response) => {
  const send = (status, value) => {
    if (response.writableEnded) return;
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  try {
    const url = new URL(request.url, 'http://local');
    if (url.pathname === '/healthz') return send(200, { ok: true });
    if (!authorized(request)) return send(401, { error: 'unauthorized' });
    const match = /^\/v1\/accounts\/([^/]+)(\/complete|\/models|\/login|\/login\/code)?$/.exec(url.pathname);
    if (!match || !ACCOUNT_ID.test(match[1])) return send(404, { error: 'not_found' });
    const [, id, action] = match;
    const body = request.method === 'GET' ? {} : await readJson(request);
    if (body.provider !== undefined && !CREDENTIAL[body.provider]) return send(400, { error: 'unsupported_provider' });

    if (action === '/complete' && request.method === 'POST') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(Number(body.timeoutMs) || 60_000, 240_000));
      response.on('close', () => { if (!response.writableFinished) controller.abort(); });
      try {
        // Time spent queued counts: a caller that has given up must not start a client.
        const result = await serialized(id, () => withSlot(async () => {
          if (controller.signal.aborted) throw new ClientFailure('unavailable', 'timeout');
          return complete(id, body, controller.signal);
        }));
        return send(200, result);
      } finally {
        clearTimeout(timer);
      }
    }
    if (action === '/models' && request.method === 'POST') {
      if (body.provider !== 'openai') return send(400, { error: 'unsupported_provider' });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        return send(200, await serialized(id, () => withSlot(() => listCodexModels(id, controller.signal))));
      } finally {
        clearTimeout(timer);
      }
    }
    if (action === '/login' && request.method === 'POST') return send(202, await startLogin(id, body.provider));
    if (action === '/login' && request.method === 'GET') return send(200, publicLogin(logins.get(id)));
    if (action === '/login' && request.method === 'DELETE') {
      const login = logins.get(id);
      if (login) endLogin(login, 'cancelled');
      return send(200, publicLogin(login));
    }
    if (action === '/login/code' && request.method === 'POST') {
      const login = logins.get(id);
      if (login?.status !== 'awaiting_user' || typeof body.code !== 'string') return send(409, { error: 'no_active_login' });
      login.child.stdin.write(`${body.code.trim()}\n`);
      return send(202, publicLogin(login));
    }
    if (!action && request.method === 'DELETE') {
      const login = logins.get(id);
      if (login) endLogin(login, 'cancelled');
      logins.delete(id);
      await serialized(id, () => rm(accountDirectory(id), { recursive: true, force: true }));
      return send(200, { removed: true });
    }
    return send(405, { error: 'method_not_allowed' });
  } catch (error) {
    if (error instanceof ClientFailure) return send(502, { error: { kind: error.kind, code: error.code, retryAfterSeconds: error.retryAfterSeconds } });
    if (error instanceof SyntaxError) return send(502, { error: { kind: 'rejected', code: 'subscription_invalid_response' } });
    console.error(JSON.stringify({ message: 'request failed', name: error?.name }));
    return send(500, { error: { kind: 'unavailable', code: 'subscription_runtime_error' } });
  }
});
if (SELFTEST) {
  process.exitCode = await selftest();
} else {
  await mkdir(path.join(DATA, 'accounts'), { recursive: true, mode: 0o700 });
  await chmod(path.join(DATA, 'accounts'), 0o700);
  server.listen(PORT, '0.0.0.0');
}
