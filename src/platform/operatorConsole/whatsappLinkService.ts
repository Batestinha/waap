import { randomBytes } from 'node:crypto';
import { type ChildProcess, fork } from 'node:child_process';
import path from 'node:path';
import { Prisma, type PrismaClient, WhatsAppLinkSessionStatus } from '@prisma/client';
import { prisma } from '../db/prisma';
import { accountLocalAuthPath, safeFileComponent } from './envFile';
import type { OperatorConsoleConfig } from './types';
import type { OperatorConsoleProfileService } from './profileService';

const PAIRING_CODE_INTERVAL_MS = 180000;
const LOG_LIMIT_CHARS = 20000;

type LinkerChildMessage = {
  type: 'started';
} | {
  type: 'qr';
  qr: unknown;
} | {
  type: 'pairingCode';
  code: string;
  receivedAt: string;
  expiresAt: string;
} | {
  type: 'pairingCodeError';
  message: string;
} | {
  type: 'ready';
  botWid: string;
} | {
  type: 'unpaired';
  previousWid: string;
} | {
  type: 'disconnected';
  reason: string;
} | {
  type: 'log';
  message: string;
} | {
  type: 'error';
  message: string;
};

interface ManagedLinkSession {
  accountId: string;
  sessionId: string;
  child: ChildProcess;
  mode: 'link' | 'unlink';
  stopping: boolean;
  forgetAccountOnUnlinked?: boolean;
}

interface LinkNewAccountInput {
  displayName: string;
}

interface PairingCodeInput {
  phoneNumber: string;
  showNotification: boolean;
}

export class OperatorConsoleWhatsAppLinkService {
  private readonly managed = new Map<string, ManagedLinkSession>();

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly profiles: OperatorConsoleProfileService,
    private readonly db: PrismaClient = prisma
  ) {}

  async linkNewAccount(rawInput: unknown): Promise<unknown> {
    const input = normalizeLinkNewAccountInput(rawInput);
    const accountId = await this.createGeneratedAccount(input.displayName);
    return this.startLinkSession(accountId);
  }

  async startAccountLinkSession(accountId: string): Promise<unknown> {
    return this.startLinkSession(accountId);
  }

  async recoverOrphanedSessions(): Promise<number> {
    const sessions = await this.db.whatsAppLinkSession.findMany({
      where: {
        status: { in: activeStatuses() }
      },
      select: { id: true }
    });
    const now = new Date();
    await Promise.all(sessions.map(async (session) => {
      await this.setStatus(session.id, WhatsAppLinkSessionStatus.STOPPED, {
        stoppedAt: now,
        lastError: 'Linker process was not active after operator console startup. Start linking again.'
      });
      await this.appendLog(session.id, 'Marked stale link session stopped during operator console startup.');
    }));
    return sessions.length;
  }

  async linkSessionState(accountId: string): Promise<unknown> {
    const [account, session] = await Promise.all([
      this.db.botAccount.findUnique({
        where: { id: accountId },
        select: { id: true, displayName: true, boundWid: true, createdAt: true, lastReadyAt: true }
      }),
      this.db.whatsAppLinkSession.findFirst({
        where: { botAccountId: accountId },
        orderBy: { startedAt: 'desc' }
      })
    ]);
    if (!account) {
      throw Object.assign(new Error(`Unknown bot account ${accountId}.`), { statusCode: 404 });
    }
    return {
      account: {
        botAccountId: account.id,
        botAccountDisplayName: account.displayName,
        boundWid: account.boundWid,
        createdAt: account.createdAt.toISOString(),
        lastReadyAt: account.lastReadyAt?.toISOString() ?? null
      },
      session: session ? linkSessionView(session, this.managed.has(accountId)) : null
    };
  }

  async requestPairingCode(accountId: string, rawInput: unknown): Promise<unknown> {
    const input = normalizePairingCodeInput(rawInput);
    const managed = this.requireManaged(accountId);
    managed.child.send?.({
      type: 'requestPairingCode',
      phoneNumber: input.phoneNumber,
      showNotification: input.showNotification,
      intervalMs: PAIRING_CODE_INTERVAL_MS
    });
    await this.appendLog(managed.sessionId, `Requested pairing code for ${redactedPhone(input.phoneNumber)}.`);
    return this.linkSessionState(accountId);
  }

  async stopLinkSession(accountId: string): Promise<unknown> {
    const managed = this.managed.get(accountId);
    if (managed) {
      managed.stopping = true;
      managed.child.send?.({ type: 'stop' });
      await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.STOPPED, {
        stoppedAt: new Date()
      });
      await this.appendLog(managed.sessionId, 'Stop requested by operator.');
      return this.linkSessionState(accountId);
    }
    const latest = await this.db.whatsAppLinkSession.findFirst({
      where: { botAccountId: accountId },
      orderBy: { startedAt: 'desc' }
    });
    if (latest && isActiveStatus(latest.status)) {
      await this.setStatus(latest.id, WhatsAppLinkSessionStatus.STOPPED, {
        stoppedAt: new Date()
      });
    }
    return this.linkSessionState(accountId);
  }

  async forgetAccount(accountId: string, rawInput: unknown): Promise<unknown> {
    const input = isRecord(rawInput) ? rawInput : {};
    if (input.confirm !== true) {
      throw new Error('Confirm is required to forget a WhatsApp account.');
    }
    const account = await this.db.botAccount.findUnique({
      where: { id: accountId },
      select: { id: true, boundWid: true }
    });
    if (!account) {
      throw Object.assign(new Error(`Unknown bot account ${accountId}.`), { statusCode: 404 });
    }
    const stoppedRuntimes = await this.stopAccountRuntimes(accountId, input, 'forgetting');
    await this.stopManagedLinkerBeforeForget(accountId);
    if (!account.boundWid) {
      const deleted = await this.deleteAccountRecord(accountId);
      return {
        ...deleted,
        stoppedRuntimes
      };
    }
    const session = await this.db.whatsAppLinkSession.create({
      data: {
        botAccountId: accountId,
        status: WhatsAppLinkSessionStatus.UNLINKING
      }
    });
    const child = this.spawnLinker(accountId, 'unlink');
    const managed: ManagedLinkSession = {
      accountId,
      sessionId: session.id,
      child,
      mode: 'unlink',
      stopping: false,
      forgetAccountOnUnlinked: true
    };
    this.registerChild(managed);
    await this.appendLog(session.id, `Started WhatsApp account unlinker before forgetting ${accountId}.`);
    return {
      accountId,
      deletePending: true,
      stoppedRuntimes,
      ...(await this.linkSessionState(accountId) as Record<string, unknown>)
    };
  }

  isAccountLinking(accountId: string): boolean {
    return this.managed.has(accountId);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.managed.values()].map(async (managed) => {
      managed.stopping = true;
      managed.child.send?.({ type: 'stop' });
      await this.waitForExit(managed.child, 5000);
    }));
    this.managed.clear();
  }

  private async startLinkSession(accountId: string): Promise<unknown> {
    if (this.managed.has(accountId)) {
      return this.linkSessionState(accountId);
    }
    const account = await this.db.botAccount.findUnique({
      where: { id: accountId },
      select: { id: true, boundWid: true }
    });
    if (!account) {
      throw Object.assign(new Error(`Unknown bot account ${accountId}.`), { statusCode: 404 });
    }
    if (account.boundWid) {
      throw new Error('This bot account is already linked. Create a new WhatsApp account link instead.');
    }
    const runtime = await this.profiles.runningRuntimeForAccount(accountId);
    if (runtime) {
      throw new Error(`Bot runtime ${runtime.botBindingId} is running for this account. Stop it in Container Runtime before linking.`);
    }
    const session = await this.db.whatsAppLinkSession.create({
      data: {
        botAccountId: accountId,
        status: WhatsAppLinkSessionStatus.STARTING,
        expiresAt: null
      }
    });
    const child = this.spawnLinker(accountId, 'link');
    const managed: ManagedLinkSession = {
      accountId,
      sessionId: session.id,
      child,
      mode: 'link',
      stopping: false
    };
    this.registerChild(managed);
    await this.appendLog(session.id, `Started WhatsApp account linker for ${accountId}.`);
    return this.linkSessionState(accountId);
  }

  private registerChild(managed: ManagedLinkSession): void {
    this.managed.set(managed.accountId, managed);
    const sessionId = managed.sessionId;
    const child = managed.child;
    child.on('message', (message) => {
      void this.handleChildMessage(managed, message as LinkerChildMessage);
    });
    child.stdout?.on('data', (chunk) => {
      void this.appendLog(sessionId, chunk.toString());
    });
    child.stderr?.on('data', (chunk) => {
      void this.appendLog(sessionId, chunk.toString());
    });
    child.on('error', (error) => {
      void this.failSession(managed, error.message);
    });
    child.on('exit', (code, signal) => {
      void this.handleExit(managed, code, signal);
    });
  }

  private async stopAccountRuntimes(accountId: string, input: Record<string, unknown>, action: string): Promise<Array<{ envFile: string; botBindingId: string; botProfileId: string }>> {
    const runtimes = await this.profiles.runningRuntimesForAccount(accountId);
    if (!runtimes.length) {
      return [];
    }
    if (input.stopRunningRuntime !== true) {
      const bindingText = runtimes.map((runtime) => runtime.botBindingId).join(', ');
      throw new Error(`Bot runtime ${bindingText} is running for this account. Confirm runtime stop before ${action}.`);
    }
    await Promise.all(runtimes.map((runtime) => this.profiles.stopBot(runtime.envFile)));
    await this.waitForAccountRuntimesStopped(accountId, runtimes.map((runtime) => runtime.botBindingId));
    return runtimes;
  }

  private async waitForAccountRuntimesStopped(accountId: string, botBindingIds: string[]): Promise<void> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const runtimes = await this.profiles.runningRuntimesForAccount(accountId);
      if (!runtimes.length) {
        return;
      }
      await sleep(500);
    }
    throw new Error(`Timed out stopping bot runtime ${botBindingIds.join(', ')}.`);
  }

  private async deleteAccountRecord(accountId: string): Promise<{ accountId: string; deletedBindings: number; deletedEnvFiles: string[]; deleted: true }> {
    const cleanup = await this.profiles.deleteAccountBindings(accountId);
    await this.db.botAccount.delete({ where: { id: accountId } });
    return {
      accountId,
      deletedBindings: cleanup.deletedBindings,
      deletedEnvFiles: cleanup.deletedEnvFiles,
      deleted: true
    };
  }

  private async stopManagedLinkerBeforeForget(accountId: string): Promise<void> {
    const managed = this.managed.get(accountId);
    if (!managed) {
      return;
    }
    if (managed.mode === 'unlink') {
      throw new Error('This account already has an active WhatsApp unlinking or forget session.');
    }
    managed.stopping = true;
    managed.child.send?.({ type: 'stop' });
    await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.STOPPED, {
      stoppedAt: new Date(),
      lastError: null
    });
    await this.appendLog(managed.sessionId, 'Stopped active WhatsApp linker before forgetting account.');
    await this.waitForExit(managed.child, 5000);
    this.managed.delete(accountId);
  }

  private spawnLinker(accountId: string, mode: 'link' | 'unlink'): ChildProcess {
    const script = path.join(__dirname, '../../runtime/accountLinker/main.js');
    return fork(script, [], {
      cwd: this.config.repoRoot,
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        BOT_ACCOUNT_ID: accountId,
        BOT_BINDING_ID: `linker-${accountId}`,
        BOT_PROFILE_ID: 'account-linker',
        WA_AUTH_STRATEGY: 'local',
        WA_LOCAL_AUTH_PATH: accountLocalAuthPath(accountId),
        WA_LINK_METHOD: 'qr',
        WA_PAIRING_CODE_INTERVAL_MS: String(PAIRING_CODE_INTERVAL_MS),
        ENABLE_WHATSAPP_RUNTIME: 'true',
        ACCOUNT_LINKER_MODE: mode
      }
    });
  }

  private async handleChildMessage(managed: ManagedLinkSession, message: LinkerChildMessage): Promise<void> {
    switch (message.type) {
      case 'started':
        await this.appendLog(managed.sessionId, 'Linker child process started.');
        return;
      case 'qr': {
        const now = new Date();
        await this.db.whatsAppLinkSession.update({
          where: { id: managed.sessionId },
          data: {
            status: WhatsAppLinkSessionStatus.QR_WAITING,
            qrCodeJson: message.qr as Prisma.InputJsonValue,
            lastQrAt: now,
            lastError: null
          }
        });
        await this.appendLog(managed.sessionId, 'Received WhatsApp QR update.');
        return;
      }
      case 'pairingCode': {
        await this.db.whatsAppLinkSession.update({
          where: { id: managed.sessionId },
          data: {
            status: WhatsAppLinkSessionStatus.PAIRING_CODE_WAITING,
            pairingCodeJson: {
              code: message.code,
              receivedAt: message.receivedAt,
              expiresAt: message.expiresAt
            },
            expiresAt: new Date(message.expiresAt),
            lastError: null
          }
        });
        await this.appendLog(managed.sessionId, 'Received WhatsApp pairing code.');
        return;
      }
      case 'pairingCodeError':
        await this.db.whatsAppLinkSession.update({
          where: { id: managed.sessionId },
          data: { lastError: message.message }
        });
        await this.appendLog(managed.sessionId, `Pairing code request failed: ${message.message}`);
        return;
      case 'ready': {
        const now = new Date();
        await this.db.$transaction([
          this.db.botAccount.update({
            where: { id: managed.accountId },
            data: {
              boundWid: message.botWid,
              lastReadyAt: now
            }
          }),
          this.db.whatsAppLinkSession.update({
            where: { id: managed.sessionId },
            data: {
              status: WhatsAppLinkSessionStatus.READY,
              readyAt: now,
              stoppedAt: now,
              lastError: null
            }
          })
        ]);
        await this.appendLog(managed.sessionId, `WhatsApp account linked as ${message.botWid}.`);
        return;
      }
      case 'unpaired': {
        const now = new Date();
        await this.db.$transaction([
          this.db.botAccount.update({
            where: { id: managed.accountId },
            data: { boundWid: null }
          }),
          this.db.whatsAppLinkSession.update({
            where: { id: managed.sessionId },
            data: {
              status: WhatsAppLinkSessionStatus.UNLINKED,
              stoppedAt: now,
              lastError: null
            }
          })
        ]);
        await this.appendLog(managed.sessionId, `WhatsApp account unlinked from ${message.previousWid}.`);
        if (managed.forgetAccountOnUnlinked) {
          try {
            await this.deleteAccountRecord(managed.accountId);
          } catch (error) {
            const failure = error instanceof Error ? error.message : String(error);
            await this.appendLog(managed.sessionId, `Failed to forget account after WhatsApp unlink: ${failure}`);
            await this.db.whatsAppLinkSession.update({
              where: { id: managed.sessionId },
              data: { lastError: failure }
            });
          }
        }
        return;
      }
      case 'disconnected':
        await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.DISCONNECTED, {
          lastError: message.reason
        });
        await this.appendLog(managed.sessionId, `WhatsApp linker disconnected: ${message.reason}`);
        return;
      case 'log':
        await this.appendLog(managed.sessionId, message.message);
        return;
      case 'error':
        await this.failSession(managed, message.message);
        return;
    }
  }

  private async handleExit(managed: ManagedLinkSession, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    this.managed.delete(managed.accountId);
    const session = await this.db.whatsAppLinkSession.findUnique({
      where: { id: managed.sessionId },
      select: { status: true }
    });
    if (
      !session ||
      session.status === WhatsAppLinkSessionStatus.READY ||
      session.status === WhatsAppLinkSessionStatus.UNLINKED ||
      session.status === WhatsAppLinkSessionStatus.FAILED
    ) {
      return;
    }
    if (managed.stopping || session.status === WhatsAppLinkSessionStatus.STOPPED) {
      await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.STOPPED, {
        stoppedAt: new Date()
      });
      return;
    }
    await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.FAILED, {
      stoppedAt: new Date(),
      lastError: `Linker exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`
    });
  }

  private async failSession(managed: ManagedLinkSession, message: string): Promise<void> {
    await this.setStatus(managed.sessionId, WhatsAppLinkSessionStatus.FAILED, {
      stoppedAt: new Date(),
      lastError: message
    });
    await this.appendLog(managed.sessionId, `Linker failed: ${message}`);
  }

  private async setStatus(sessionId: string, status: WhatsAppLinkSessionStatus, data: {
    stoppedAt?: Date | undefined;
    lastError?: string | null | undefined;
  } = {}): Promise<void> {
    await this.db.whatsAppLinkSession.update({
      where: { id: sessionId },
      data: {
        status,
        ...(data.stoppedAt !== undefined ? { stoppedAt: data.stoppedAt } : {}),
        ...(data.lastError !== undefined ? { lastError: data.lastError } : {})
      }
    });
  }

  private requireManaged(accountId: string): ManagedLinkSession {
    const managed = this.managed.get(accountId);
    if (!managed) {
      throw Object.assign(new Error('No active WhatsApp linking session for this account.'), { statusCode: 409 });
    }
    return managed;
  }

  private async createGeneratedAccount(displayName: string): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const suffix = randomBytes(3).toString('hex');
      const id = `wa-${safeFileComponent(displayName).toLowerCase()}-${suffix}`;
      const existing = await this.db.botAccount.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        await this.db.botAccount.create({
          data: {
            id,
            displayName
          }
        });
        return id;
      }
    }
    throw new Error('Unable to generate a unique bot account ID.');
  }

  private async appendLog(sessionId: string, message: string): Promise<void> {
    const text = normalizeLogLine(message);
    const current = await this.db.whatsAppLinkSession.findUnique({
      where: { id: sessionId },
      select: { logs: true }
    });
    if (!current) {
      return;
    }
    await this.db.whatsAppLinkSession.update({
      where: { id: sessionId },
      data: {
        logs: boundedLog(`${current.logs}${text}`)
      }
    });
  }

  private waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const timeout = setTimeout(() => resolve(false), timeoutMs);
      timeout.unref();
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }
}

function normalizeLinkNewAccountInput(rawInput: unknown): LinkNewAccountInput {
  const input = isRecord(rawInput) ? rawInput : {};
  const displayName = String(input.displayName || input.botAccountDisplayName || '').trim();
  if (!displayName) {
    throw new Error('Account display name is required.');
  }
  return { displayName };
}

function normalizePairingCodeInput(rawInput: unknown): PairingCodeInput {
  const input = isRecord(rawInput) ? rawInput : {};
  const phoneNumber = String(input.phoneNumber || '').replace(/\D/g, '');
  if (!phoneNumber) {
    throw new Error('Pairing phone number is required.');
  }
  return {
    phoneNumber,
    showNotification: input.showNotification !== false
  };
}

function linkSessionView(session: {
  id: string;
  botAccountId: string;
  status: WhatsAppLinkSessionStatus;
  qrCodeJson: Prisma.JsonValue | null;
  pairingCodeJson: Prisma.JsonValue | null;
  startedAt: Date;
  lastQrAt: Date | null;
  readyAt: Date | null;
  stoppedAt: Date | null;
  expiresAt: Date | null;
  lastError: string | null;
  logs: string;
}, active: boolean): unknown {
  return {
    id: session.id,
    botAccountId: session.botAccountId,
    status: session.status,
    active,
    qrCode: session.qrCodeJson,
    pairingCode: session.pairingCodeJson,
    startedAt: session.startedAt.toISOString(),
    lastQrAt: session.lastQrAt?.toISOString() ?? null,
    readyAt: session.readyAt?.toISOString() ?? null,
    stoppedAt: session.stoppedAt?.toISOString() ?? null,
    expiresAt: session.expiresAt?.toISOString() ?? null,
    lastError: session.lastError,
    logs: session.logs
  };
}

function isActiveStatus(status: WhatsAppLinkSessionStatus): boolean {
  return activeStatuses().includes(status);
}

function activeStatuses(): WhatsAppLinkSessionStatus[] {
  return [
    WhatsAppLinkSessionStatus.STARTING,
    WhatsAppLinkSessionStatus.UNLINKING,
    WhatsAppLinkSessionStatus.QR_WAITING,
    WhatsAppLinkSessionStatus.PAIRING_CODE_WAITING,
    WhatsAppLinkSessionStatus.DISCONNECTED
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeLogLine(message: string): string {
  return message.endsWith('\n') ? message : `${message}\n`;
}

function boundedLog(log: string): string {
  return log.length > LOG_LIMIT_CHARS ? log.slice(log.length - LOG_LIMIT_CHARS) : log;
}

function redactedPhone(phoneNumber: string): string {
  return phoneNumber.length <= 4 ? '****' : `${'*'.repeat(Math.max(0, phoneNumber.length - 4))}${phoneNumber.slice(-4)}`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
