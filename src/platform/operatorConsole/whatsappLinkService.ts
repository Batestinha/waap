import { assertDisposable } from './deletionGuard';
import { adoptCompanion } from '../whatsapp/companion';
import { randomBytes } from 'node:crypto';
import { whatsAppSessionLoggedOutReason } from './whatsappLoggedOut';
import { type ChildProcess, fork } from 'node:child_process';
import path from 'node:path';
import { Prisma, type PrismaClient, WhatsAppProviderLinkStatus, WhatsAppSessionState } from '@prisma/client';
import { prisma } from '../db/prisma';
import { safeFileComponent, whatsappSessionLocalAuthPath } from './envFile';
import type { OperatorConsoleConfig } from './types';
import type { OperatorConsoleAccountRuntimeService } from './accountRuntimeService';
import { ensureLocalAuthPathWritable, runtimeUserChildOptions, sessionLinkerChildEnvironment } from './localAuthPermissions';
import {
  cleanWhatsAppAccountDisplayName,
  ensureWhatsAppAccountForPhone,
  ensureWhatsAppAccountForResolvedIdentity,
  formattedPhoneNumber,
  normalizePhoneNumber
} from '../whatsapp/accountService';
import { IdentityAddressService } from '../identity/identityAddressService';
import {
  sessionLinkerReadyIdentitySchema,
  type SessionLinkerReadyIdentity
} from '../../runtime/sessionLinker/readyIdentity';
import type { TransportProviderRuntimeId } from '../transport/transportTypes';
import { PrimaryDeviceClient, primaryDeviceNumber } from '../primaryDevice/client';
import { WHATSAPP_CONNECTION_PROVIDER_ID } from './whatsappConnection';

const PAIRING_CODE_INTERVAL_MS = 180000;
const PAIRING_CODE_REQUEST_TIMEOUT_MS = 45000;
const LOG_LIMIT_CHARS = 20000;
/** The account's one WhatsApp connection: every link, pairing code and unlink here is for it. */
const CONNECTION_PROVIDER_ID = WHATSAPP_CONNECTION_PROVIDER_ID;

type LinkerChildMessage = {
  type: 'started';
} | {
  type: 'qr';
  qr: unknown;
} | {
  type: 'pairingCode';
  requestId?: string | undefined;
  providerId?: TransportProviderRuntimeId | undefined;
  code: string;
  receivedAt: string;
  expiresAt: string;
} | {
  type: 'pairingCodeError';
  requestId?: string | undefined;
  message: string;
} | {
  type: 'ready';
  provisionalCompanion?: boolean;
  botWid: string;
  identity: SessionLinkerReadyIdentity;
  providerId?: TransportProviderRuntimeId | undefined;
  displayName?: string | undefined;
} | {
  type: 'unpaired';
  providerId?: TransportProviderRuntimeId | undefined;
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

interface ManagedProviderTarget {
  sessionId: string;
  whatsAppAccountId?: string | undefined;
  /** Set when the linker targets the WhatsApp connection by provider; an unlinker of the whole session has none. */
  providerId?: TransportProviderRuntimeId | undefined;
}

interface ManagedSessionLink extends ManagedProviderTarget {
  child: ChildProcess;
  mode: 'link' | 'unlink';
  stopping: boolean;
  forgetAfterUnlinked?: boolean;
  eventQueue?: Promise<void>;
}

interface LinkNewSessionInput {
  displayName?: string | undefined;
  phoneNumber?: string | undefined;
}

interface PairingCodeInput {
  providerId: TransportProviderRuntimeId;
  phoneNumber: string;
  showNotification: boolean;
  waitForResult: boolean;
  resetAuth?: boolean | undefined;
  stopRunningRuntime?: boolean | undefined;
  whatsAppAccountId?: string | undefined;
}

interface PendingPairingCodeRequest {
  sessionId: string;
  providerId: TransportProviderRuntimeId;
  resolve: (code: string) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

/** One pairing code handed to the primary device: `entering` until the device answers. */
export interface PrimaryDeviceCodeEntry {
  providerId: string | null;
  at: number;
  outcome: 'entering' | 'entered' | 'refused' | 'failed';
  /** The sidecar's refusal reason (not-held, identity, blocked, ui, busy). */
  reason?: string;
}

interface StartLinkSessionInput {
  providerId: TransportProviderRuntimeId;
  resetAuth?: boolean | undefined;
  stopRunningRuntime?: boolean | undefined;
  whatsAppAccountId?: string | undefined;
}

interface LinkTargetAccount {
  id: string;
  identityId: string | null;
  displayName: string | null;
  wid: string | null;
  phoneNumber: string | null;
}

interface SessionProviderLinkRow {
  providerId: string;
  status: WhatsAppProviderLinkStatus;
  linkedWid: string | null;
  lastReadyAt?: Date | null | undefined;
  lastError?: string | null | undefined;
}

interface AccountProviderLogoutResult {
  sessionIds: string[];
  attempted: Array<{ sessionId: string; providerId: string }>;
  skipped: Array<{ sessionId: string; providerId: string; reason: string }>;
  failed: Array<{ sessionId: string; providerId: string; error: string }>;
}

export class OperatorConsoleWhatsAppLinkService {
  private readonly managed = new Map<string, ManagedSessionLink>();
  private readonly pendingSessionStarts = new Map<string, Promise<unknown>>();
  private readonly pendingPairingCodeRequests = new Map<string, PendingPairingCodeRequest>();
  private readonly identityAddresses: Pick<
    IdentityAddressService,
    'findByWid'
  >;
  /** Types provider pairing codes on the accounts' primary device; null when this install has none. */
  private readonly primaryDevice: Pick<PrimaryDeviceClient, 'linkCode'> | null;
  /** What the primary device last did with each session's pairing code (read by the relink supervisor). */
  private readonly primaryDeviceEntries = new Map<string, PrimaryDeviceCodeEntry>();

  constructor(
    private readonly config: OperatorConsoleConfig,
    private readonly accountRuntimes: OperatorConsoleAccountRuntimeService,
    private readonly db: PrismaClient = prisma,
    identityAddresses?: Pick<
      IdentityAddressService,
      'findByWid'
    > | undefined,
    primaryDevice?: Pick<PrimaryDeviceClient, 'linkCode'> | null | undefined
  ) {
    this.identityAddresses = identityAddresses ?? new IdentityAddressService(db);
    this.primaryDevice = primaryDevice === undefined ? PrimaryDeviceClient.fromEnv() : primaryDevice;
  }

  async linkNewSession(rawInput: unknown): Promise<unknown> {
    const input = normalizeLinkNewSessionInput(rawInput);
    // Refuses anything but the WhatsApp connection (another provider or a primary-provider choice from an old page) up front.
    normalizeStartLinkSessionInput(rawInput);
    const account = input.phoneNumber
      ? await ensureWhatsAppAccountForPhone(
        this.db,
        input.phoneNumber,
        input.displayName
      )
      : null;
    const sessionId = await this.createGeneratedSession(input.displayName ?? (input.phoneNumber ? formattedPhoneNumber(input.phoneNumber) ?? input.phoneNumber : undefined));
    return this.startLinkSession(sessionId, {
      ...(isRecord(rawInput) ? rawInput : {}),
      ...(account?.id ? { whatsAppAccountId: account.id } : {})
    });
  }

  async startSessionLink(sessionId: string, rawInput: unknown = {}): Promise<unknown> {
    return this.startLinkSession(sessionId, rawInput);
  }

  async recoverOrphanedSessions(): Promise<number> {
    const staleMessage = 'Linker process was not active after operator console startup. Start linking again.';
    const [sessions, providerLinks] = await Promise.all([
      this.db.whatsAppSession.findMany({
        where: { state: { in: activeStates() } },
        select: { id: true, wid: true }
      }),
      // Only the WhatsApp connection's links: rows of any other provider are left alone.
      this.db.whatsAppProviderLink.findMany({
        where: { status: WhatsAppProviderLinkStatus.LINKING, providerId: CONNECTION_PROVIDER_ID },
        select: {
          whatsAppAccountId: true,
          whatsAppSessionId: true,
          providerId: true
        }
      })
    ]);
    await Promise.all(sessions.map(async (session) => {
      await this.setState(session.id, WhatsAppSessionState.DISCONNECTED, {
        lastError: staleMessage
      });
      await this.appendLog(session.id, 'Marked stale WhatsApp session linking state disconnected during operator console startup.');
    }));
    await Promise.all(providerLinks.map(async (link) => {
      await this.db.whatsAppProviderLink.update({
        where: {
          whatsAppAccountId_providerId: {
            whatsAppAccountId: link.whatsAppAccountId,
            providerId: link.providerId
          }
        },
        data: {
          status: WhatsAppProviderLinkStatus.ERROR,
          lastError: staleMessage
        }
      });
      if (link.whatsAppSessionId) {
        await this.appendLog(
          link.whatsAppSessionId,
          'Marked stale WhatsApp connection linking state failed during operator console startup.'
        );
      }
    }));
    return sessions.length + providerLinks.length;
  }

  async sessionState(sessionId: string): Promise<unknown> {
    const session = await this.db.whatsAppSession.findUnique({ where: { id: sessionId } });
    if (!session) {
      throw Object.assign(new Error(`Unknown WhatsApp session ${sessionId}.`), { statusCode: 404 });
    }
    return {
      session: sessionView(
        session,
        this.managed.get(sessionId),
        this.hasPendingPairingCodeRequest(sessionId)
      )
    };
  }

  async requestPairingCode(sessionId: string, rawInput: unknown): Promise<unknown> {
    const input = normalizePairingCodeInput(rawInput);
    let managed = this.managed.get(sessionId);
    if (!managed) {
      // resetAuth replaces credentials WhatsApp no longer accepts (a number registered anew, e.g. moved to the other
      // WhatsApp app): the session's saved WhatsApp ID still looks linked until a runtime sees the logout (12-06).
      if (!input.resetAuth && await this.connectionAlreadyLinked(sessionId)) {
        await this.appendLog(sessionId, 'The WhatsApp connection is already linked; skipped pairing-code request.');
        return this.sessionState(sessionId);
      }
      await this.startLinkSession(sessionId, {
        providerId: input.providerId,
        ...(input.whatsAppAccountId ? { whatsAppAccountId: input.whatsAppAccountId } : {}),
        ...(input.resetAuth ? { resetAuth: true } : {}),
        ...(input.stopRunningRuntime ? { stopRunningRuntime: true } : {})
      });
      managed = this.managed.get(sessionId);
      if (!managed && await this.providerPairingAlreadyCompleted(sessionId, input.providerId)) {
        await this.appendLog(sessionId, 'The WhatsApp connection linked before a pairing code was needed.');
        return this.sessionState(sessionId);
      }
      managed = this.requireManaged(sessionId);
    }
    if (managed.mode !== 'link') {
      throw new Error('This WhatsApp session is currently unlinking. Wait for unlinking to finish before requesting a pairing code.');
    }
    if (managed.providerId && managed.providerId !== input.providerId) {
      throw new Error(`This linker is preparing ${managed.providerId}; it cannot request a ${input.providerId} pairing code.`);
    }
    const account = await this.targetAccountForSession(sessionId, input.whatsAppAccountId);
    const accountPhoneNumber = account?.phoneNumber ?? null;
    if (accountPhoneNumber && input.phoneNumber !== accountPhoneNumber) {
      throw new Error(`Pairing-code number ${redactedPhone(input.phoneNumber)} does not match selected WhatsApp account ${redactedPhone(accountPhoneNumber)}.`);
    }
    const phoneNumber = accountPhoneNumber ?? input.phoneNumber;
    if (await this.providerPairingAlreadyCompleted(sessionId, input.providerId)) {
      await this.appendLog(sessionId, 'The WhatsApp connection linked before a pairing code was needed.');
      return this.sessionState(sessionId);
    }
    const requestId = randomBytes(12).toString('hex');
    const completion = this.registerPairingCodeRequest(managed.sessionId, input.providerId, requestId);
    try {
      managed.child.send?.({
        type: 'requestPairingCode',
        requestId,
        providerId: input.providerId,
        phoneNumber,
        showNotification: input.showNotification,
        intervalMs: PAIRING_CODE_INTERVAL_MS
      });
      await this.appendLog(managed.sessionId, `Requested ${input.providerId} pairing code for ${redactedPhone(phoneNumber)}.`);
      if (!input.waitForResult) {
        void completion.catch((error) => this.recordDeferredPairingCodeFailure(sessionId, input.providerId, error));
        return this.sessionState(sessionId);
      }
      await completion;
      return this.sessionState(sessionId);
    } catch (error) {
      const detail = errorMessage(error);
      this.rejectPairingCodeRequest(requestId, detail);
      if (await this.providerPairingAlreadyCompleted(sessionId, input.providerId)) {
        await this.appendLog(
          sessionId,
          'Ignored obsolete pairing-code failure because the WhatsApp connection is already linked.'
        );
        return this.sessionState(sessionId);
      }
      await this.setState(sessionId, undefined, { lastError: detail });
      throw error;
    }
  }

  async stopLinkSession(sessionId: string): Promise<unknown> {
    const managed = this.managed.get(sessionId);
    if (managed) {
      this.rejectSessionPairingCodeRequests(sessionId, 'WhatsApp linking was canceled.');
      managed.stopping = true;
      managed.child.send?.({ type: 'stop' });
      await this.setState(sessionId, WhatsAppSessionState.DISCONNECTED, {
        lastError: 'Stop requested by operator.'
      });
      await this.appendLog(sessionId, 'Stop requested by operator.');
      return this.sessionState(sessionId);
    }
    await this.setState(sessionId, WhatsAppSessionState.DISCONNECTED, {
      lastError: 'Linking is not running.'
    });
    return this.sessionState(sessionId);
  }

  async forgetSession(sessionId: string, rawInput: unknown): Promise<unknown> {
    const input = isRecord(rawInput) ? rawInput : {};
    if (input.confirm !== true) {
      throw new Error('Confirm is required to forget a WhatsApp session.');
    }
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, wid: true, whatsAppAccountId: true }
    });
    if (!session) {
      throw Object.assign(new Error(`Unknown WhatsApp session ${sessionId}.`), { statusCode: 404 });
    }
    await assertDisposable(this.db, { sessionId });
    const stoppedRuntimes = await this.stopSessionRuntimes(sessionId, input, 'forgetting');
    await this.stopManagedLinkerBeforeForget(sessionId);
    if (!session.wid) {
      const deleted = await this.deleteSessionRecord(sessionId);
      return { ...deleted, stoppedRuntimes };
    }
    await this.setState(sessionId, WhatsAppSessionState.UNLINKING, { lastError: null });
    const child = this.spawnLinker(sessionId, 'unlink', {
      pairingPhoneNumber: await this.unlinkAccountNumber(sessionId, session.whatsAppAccountId)
    });
    const managed: ManagedSessionLink = {
      sessionId,
      child,
      mode: 'unlink',
      stopping: false,
      forgetAfterUnlinked: true
    };
    this.registerChild(managed);
    await this.appendLog(sessionId, `Started WhatsApp unlinker before forgetting ${sessionId}.`);
    return {
      sessionId,
      deletePending: true,
      stoppedRuntimes,
      ...(await this.sessionState(sessionId) as Record<string, unknown>)
    };
  }

  async unlinkSession(sessionId: string, rawInput: unknown): Promise<unknown> {
    const input = isRecord(rawInput) ? rawInput : {};
    if (input.confirm !== true) {
      throw new Error('Confirm is required to forget a WhatsApp link.');
    }
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, wid: true, whatsAppAccountId: true }
    });
    if (!session) {
      throw Object.assign(new Error(`Unknown WhatsApp session ${sessionId}.`), { statusCode: 404 });
    }
    const stoppedRuntimes = await this.stopSessionRuntimes(sessionId, input, 'unlinking');
    await this.stopManagedLinkerBeforeForget(sessionId);
    if (!session.wid) {
      await this.setState(sessionId, WhatsAppSessionState.UNLINKED, {
        wid: null,
        lastError: null,
        clearQr: true,
        clearPairingCode: true
      });
      await this.appendLog(sessionId, 'WhatsApp link already absent; marked session unlinked.');
      return {
        sessionId,
        unlinked: true,
        stoppedRuntimes,
        ...(await this.sessionState(sessionId) as Record<string, unknown>)
      };
    }
    await this.setState(sessionId, WhatsAppSessionState.UNLINKING, { lastError: null });
    const child = this.spawnLinker(sessionId, 'unlink', {
      pairingPhoneNumber: await this.unlinkAccountNumber(sessionId, session.whatsAppAccountId)
    });
    const managed: ManagedSessionLink = {
      sessionId,
      child,
      mode: 'unlink',
      stopping: false
    };
    this.registerChild(managed);
    await this.appendLog(sessionId, `Started WhatsApp unlinker for ${sessionId}.`);
    return {
      sessionId,
      unlinkPending: true,
      stoppedRuntimes,
      ...(await this.sessionState(sessionId) as Record<string, unknown>)
    };
  }

  async unlinkProvider(sessionId: string, rawInput: unknown): Promise<unknown> {
    const input = normalizeProviderUnlinkInput(rawInput);
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, wid: true, whatsAppAccountId: true }
    });
    if (!session) {
      throw Object.assign(new Error(`Unknown WhatsApp session ${sessionId}.`), { statusCode: 404 });
    }
    if (!session.wid) {
      await this.setState(sessionId, WhatsAppSessionState.UNLINKED, {
        wid: null,
        lastError: null,
        clearQr: true,
        clearPairingCode: true
      });
      await this.appendLog(sessionId, 'WhatsApp connection link already absent; marked session unlinked.');
      return {
        sessionId,
        providerId: input.providerId,
        unlinked: true,
        ...(await this.sessionState(sessionId) as Record<string, unknown>)
      };
    }
    const stoppedRuntimes = await this.stopSessionRuntimes(sessionId, input, 'unlinking the WhatsApp connection');
    await this.stopManagedLinkerBeforeForget(sessionId);
    await this.setState(sessionId, WhatsAppSessionState.UNLINKING, { lastError: null });
    const child = this.spawnLinker(sessionId, 'unlink', {
      providerId: input.providerId,
      pairingPhoneNumber: await this.unlinkAccountNumber(sessionId, session.whatsAppAccountId)
    });
    const managed: ManagedSessionLink = {
      sessionId,
      child,
      mode: 'unlink',
      ...(session.whatsAppAccountId ? { whatsAppAccountId: session.whatsAppAccountId } : {}),
      providerId: input.providerId,
      stopping: false
    };
    this.registerChild(managed);
    await this.appendLog(sessionId, `Started the WhatsApp connection unlinker for ${sessionId}.`);
    return {
      sessionId,
      providerId: input.providerId,
      unlinkPending: true,
      stoppedRuntimes,
      ...(await this.sessionState(sessionId) as Record<string, unknown>)
    };
  }

  async unlinkAccountProvidersForDeletion(whatsAppAccountId: string, rawInput: unknown): Promise<AccountProviderLogoutResult> {
    const account = await this.db.whatsAppAccount.findUnique({
      where: { id: whatsAppAccountId },
      include: {
        sessions: {
          select: {
            id: true,
            wid: true,
            localAuthPath: true
          },
          orderBy: { id: 'asc' }
        }
      }
    }).catch(() => null);
    const result: AccountProviderLogoutResult = { sessionIds: [], attempted: [], skipped: [], failed: [] };
    if (!account) {
      return result;
    }
    result.sessionIds = account.sessions.map((session) => session.id);
    const input = isRecord(rawInput) ? rawInput : {};
    const stopRunningRuntime = input.stopRunningRuntime === true;
    // Only the WhatsApp connection logs out; the WhatsApp Web viewer logs its own device out.
    for (const session of account.sessions) {
      if (session.wid) {
        await this.tryUnlinkAccountProviderBeforeDeletion(session.id, CONNECTION_PROVIDER_ID, stopRunningRuntime, result);
      } else {
        result.skipped.push({ sessionId: session.id, providerId: CONNECTION_PROVIDER_ID, reason: 'The WhatsApp connection has no linked WhatsApp WID.' });
      }
    }
    return result;
  }

  /** Whether this install types pairing codes on a primary device. */
  hasPrimaryDevice(): boolean {
    return this.primaryDevice !== null;
  }

  /** The primary device's last pairing-code outcome for this session, if any since the console started. */
  primaryDeviceEntry(sessionId: string): PrimaryDeviceCodeEntry | undefined {
    return this.primaryDeviceEntries.get(sessionId);
  }

  /** Adds a line to the session's link log (numbers must already be redacted). */
  async appendSessionLog(sessionId: string, message: string): Promise<void> {
    await this.appendLog(sessionId, message);
  }

  isSessionLinking(sessionId: string): boolean {
    return this.managed.has(sessionId);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.managed.values()].map(async (managed) => {
      managed.stopping = true;
      managed.child.send?.({ type: 'stop' });
      await this.waitForExit(managed.child, 5000);
    }));
    this.managed.clear();
  }

  private async startLinkSession(sessionId: string, rawInput: unknown = {}): Promise<unknown> {
    if (this.managed.has(sessionId)) {
      return this.sessionState(sessionId);
    }
    const pending = this.pendingSessionStarts.get(sessionId);
    if (pending) {
      await pending;
      return this.sessionState(sessionId);
    }
    const start = this.startLinkSessionOnce(sessionId, rawInput);
    this.pendingSessionStarts.set(sessionId, start);
    try {
      return await start;
    } finally {
      if (this.pendingSessionStarts.get(sessionId) === start) {
        this.pendingSessionStarts.delete(sessionId);
      }
    }
  }

  private async startLinkSessionOnce(sessionId: string, rawInput: unknown): Promise<unknown> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, wid: true }
    });
    if (!session) {
      throw Object.assign(new Error(`Unknown WhatsApp session ${sessionId}.`), { statusCode: 404 });
    }
    const input = normalizeStartLinkSessionInput(rawInput);
    const providerId = input.providerId;
    const account = await this.targetAccountForSession(sessionId, input.whatsAppAccountId);
    const accountPhoneNumber = account?.phoneNumber ?? undefined;
    if (input.resetAuth && !account?.wid && !session.wid) {
      throw new Error('Relinking the WhatsApp connection requires a previously linked WhatsApp identity.');
    }
    if (input.resetAuth && !accountPhoneNumber) {
      throw new Error('Relinking the WhatsApp connection requires a known WhatsApp account number.');
    }
    const stoppedRuntimes = await this.stopSessionRuntimes(
      sessionId,
      { ...(input.stopRunningRuntime ? { stopRunningRuntime: true } : {}) },
      'linking the WhatsApp connection'
    );
    await this.setState(sessionId, WhatsAppSessionState.STARTING, {
      lastError: null,
      clearQr: true,
      clearPairingCode: true
    });
    const target: ManagedProviderTarget = {
      sessionId,
      ...(account?.id ? { whatsAppAccountId: account.id } : {}),
      providerId
    };
    await this.setProviderLinkStatus(target, WhatsAppProviderLinkStatus.LINKING, {
      linkedWid: session.wid ?? account?.wid ?? null,
      lastError: null
    });
    let child: ChildProcess;
    try {
      child = this.spawnLinker(sessionId, 'link', {
        providerId,
        ...(account?.id ? { whatsAppAccountId: account.id } : {}),
        resetAuthOnStart: input.resetAuth,
        ...(accountPhoneNumber ? { pairingPhoneNumber: accountPhoneNumber } : {})
      });
    } catch (error) {
      const detail = `Unable to start the WhatsApp connection linker: ${errorMessage(error)}`;
      await this.failSession(target, detail);
      throw new Error(detail);
    }
    const managed: ManagedSessionLink = {
      ...target,
      child,
      mode: 'link',
      stopping: false
    };
    // Attach listeners before the first await after fork. A linker can reject
    // invalid startup configuration and exit in less than one event-loop turn.
    this.registerChild(managed);
    await this.appendLog(sessionId, `Started WhatsApp linker for ${sessionId}.`);
    return {
      stoppedRuntimes,
      ...(await this.sessionState(sessionId) as Record<string, unknown>)
    };
  }

  private registerChild(managed: ManagedSessionLink): void {
    this.managed.set(managed.sessionId, managed);
    const child = managed.child;
    child.on('message', (message) => {
      this.runChildTask(managed, 'message', () => this.handleChildMessage(managed, message as LinkerChildMessage));
    });
    child.stdout?.on('data', (chunk) => {
      this.runChildTask(managed, 'stdout', () => this.appendLog(managed.sessionId, chunk.toString()));
    });
    child.stderr?.on('data', (chunk) => {
      this.runChildTask(managed, 'stderr', () => this.appendLog(managed.sessionId, chunk.toString()));
    });
    child.on('error', (error) => {
      this.runChildTask(managed, 'error', () => this.failSession(managed, error.message));
    });
    child.on('exit', (code, signal) => {
      this.runChildTask(managed, 'exit', () => this.handleExit(managed, code, signal));
    });
  }

  private runChildTask(managed: ManagedSessionLink, eventName: string, task: () => Promise<void>): void {
    const previous = managed.eventQueue ?? Promise.resolve();
    managed.eventQueue = previous
      .catch(() => undefined)
      .then(task)
      .catch(async (error) => {
        try {
          await this.reportChildTaskError(managed, eventName, error);
        } catch (reportError) {
          console.error(
            `WhatsApp linker ${eventName} error reporting failed for ${managed.sessionId}: ${errorMessage(reportError)}`
          );
        }
      });
  }

  private async reportChildTaskError(
    managed: ManagedSessionLink,
    eventName: string,
    error: unknown
  ): Promise<void> {
    if (isMissingWhatsAppSessionUpdateError(error)) {
      return;
    }
    const detail = errorMessage(error);
    console.error(`WhatsApp linker ${eventName} handler failed for ${managed.sessionId}: ${detail}`);
    await this.appendLog(managed.sessionId, `WhatsApp linker ${eventName} handler failed: ${detail}`).catch(() => undefined);
  }

  private async stopSessionRuntimes(sessionId: string, input: Record<string, unknown>, action: string): Promise<Array<{ envFile: string; runtimeBindingId: string; whatsAppAccountId: string }>> {
    const runtimes = await this.accountRuntimes.runningRuntimesForSession(sessionId);
    if (!runtimes.length) {
      return [];
    }
    if (input.stopRunningRuntime !== true) {
      const bindingText = runtimes.map((runtime) => runtime.runtimeBindingId).join(', ');
      throw new Error(`Runtime ${bindingText} is running for this WhatsApp session. Confirm runtime stop before ${action}.`);
    }
    await Promise.all(runtimes.map((runtime) => this.accountRuntimes.stopBot(runtime.envFile)));
    await this.waitForSessionRuntimesStopped(sessionId, runtimes.map((runtime) => runtime.runtimeBindingId));
    return runtimes;
  }

  private async waitForSessionRuntimesStopped(sessionId: string, runtimeBindingIds: string[]): Promise<void> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const runtimes = await this.accountRuntimes.runningRuntimesForSession(sessionId);
      if (!runtimes.length) {
        return;
      }
      await sleep(500);
    }
    throw new Error(`Timed out stopping runtime ${runtimeBindingIds.join(', ')} for WhatsApp session ${sessionId}.`);
  }

  private async deleteSessionRecord(sessionId: string): Promise<{ sessionId: string; deletedBindings: number; deletedEnvFiles: string[]; deleted: true }> {
    const cleanup = await this.accountRuntimes.deleteSessionBindings(sessionId);
    await this.db.whatsAppSession.delete({ where: { id: sessionId } });
    return {
      sessionId,
      deletedBindings: cleanup.deletedBindings,
      deletedEnvFiles: cleanup.deletedEnvFiles,
      deleted: true
    };
  }

  private async stopManagedLinkerBeforeForget(sessionId: string): Promise<void> {
    const managed = this.managed.get(sessionId);
    if (!managed) {
      return;
    }
    if (managed.mode === 'unlink') {
      throw new Error('This WhatsApp session already has an active unlinking or forget operation.');
    }
    managed.stopping = true;
    managed.child.send?.({ type: 'stop' });
    await this.setState(sessionId, WhatsAppSessionState.DISCONNECTED, {
      lastError: null
    });
    await this.appendLog(sessionId, 'Stopped active WhatsApp linker before forgetting session.');
    await this.waitForExit(managed.child, 5000);
    this.managed.delete(sessionId);
  }

  /**
   * The number of the account whose credentials an unlinker opens. The whatsmeow store holds every bot's device, and a
   * linker without the number cannot tell them apart (12-06: "multiple saved whatsmeow devices match"). A session that
   * lost its account still names it in its provider links.
   */
  private async unlinkAccountNumber(sessionId: string, whatsAppAccountId: string | null): Promise<string | undefined> {
    const accountId = whatsAppAccountId ?? (await this.db.whatsAppProviderLink.findMany({
      where: { whatsAppSessionId: sessionId },
      orderBy: { updatedAt: 'desc' },
      select: { whatsAppAccountId: true },
      take: 1
    }))[0]?.whatsAppAccountId;
    if (!accountId) return undefined;
    const account = await this.db.whatsAppAccount.findUnique({ where: { id: accountId }, select: { phoneNumber: true } });
    return account?.phoneNumber || undefined;
  }

  private spawnLinker(sessionId: string, mode: 'link' | 'unlink', options: {
    providerId?: TransportProviderRuntimeId | undefined;
    whatsAppAccountId?: string | undefined;
    resetAuthOnStart?: boolean | undefined;
    pairingPhoneNumber?: string | null | undefined;
  } = {}): ChildProcess {
    const script = path.join(__dirname, '../../runtime/sessionLinker/main.js');
    const localAuthPath = whatsappSessionLocalAuthPath(sessionId);
    try {
      ensureLocalAuthPathWritable(localAuthPath, sessionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void this.appendLog(
        sessionId,
        `Unable to prepare Web feature LocalAuth directory ${localAuthPath}; continuing with whatsmeow-owned linking: ${message}`
      ).catch(() => undefined);
    }
    const runtimeEnv = sessionLinkerChildEnvironment();
    return fork(script, [], {
      cwd: this.config.repoRoot,
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      ...runtimeUserChildOptions(),
      env: {
        ...process.env,
        ...runtimeEnv,
        WHATSAPP_SESSION_ID: sessionId,
        RUNTIME_BINDING_ID: `linker-${sessionId}`,
        WHATSAPP_ACCOUNT_ID: 'session-linker',
        WA_AUTH_STRATEGY: 'local',
        WA_LOCAL_AUTH_PATH: localAuthPath,
        WA_LINK_METHOD: 'qr',
        WA_WEB_FEATURE_START_TIMEOUT_MS: '600000',
        ...(options.pairingPhoneNumber ? { WA_PAIRING_PHONE_NUMBER: options.pairingPhoneNumber } : {}),
        ...(options.resetAuthOnStart ? { WA_WHATSMEOW_RESET_AUTH_ON_START: 'true' } : {}),
        WA_PAIRING_CODE_INTERVAL_MS: String(PAIRING_CODE_INTERVAL_MS),
        SESSION_LINKER_MODE: mode,
        SESSION_LINKER_WHATSAPP_ACCOUNT_ID: options.whatsAppAccountId ?? '',
        ...(options.providerId ? { SESSION_LINKER_PROVIDER_ID: options.providerId } : {})
      }
    });
  }

  private async handleChildMessage(managed: ManagedSessionLink, message: LinkerChildMessage): Promise<void> {
    switch (message.type) {
      case 'started':
        await this.appendLog(managed.sessionId, 'Linker child process started.');
        return;
      case 'qr':
        await this.setState(managed.sessionId, WhatsAppSessionState.QR_WAITING, {
          qrCodeJson: message.qr as Prisma.InputJsonValue,
          lastQrAt: new Date(),
          lastError: null
        });
        await this.appendLog(managed.sessionId, 'Received WhatsApp QR update.');
        return;
      case 'pairingCode':
        await this.setState(managed.sessionId, WhatsAppSessionState.PAIRING_CODE_WAITING, {
          pairingCodeJson: {
            ...(message.providerId ? { providerId: message.providerId } : {}),
            code: message.code,
            receivedAt: message.receivedAt,
            expiresAt: message.expiresAt
          },
          lastError: null
        });
        await this.appendLog(managed.sessionId, `Received ${message.providerId ?? 'WhatsApp'} pairing code.`);
        if (message.requestId) {
          this.resolvePairingCodeRequest(message.requestId, message.code);
        }
        // Not awaited: the provider's ready event arrives while the device is typing.
        void this.enterPairingCodeOnPrimaryDevice(managed, message.providerId, message.code);
        return;
      case 'pairingCodeError':
        if (message.requestId && !this.pendingPairingCodeRequests.has(message.requestId)) {
          await this.appendLog(
            managed.sessionId,
            `Ignored obsolete pairing-code failure after its request had already completed.`
          );
          return;
        }
        await this.setState(managed.sessionId, undefined, { lastError: message.message });
        await this.appendLog(managed.sessionId, `Pairing code request failed: ${message.message}`);
        if (message.requestId) {
          this.rejectPairingCodeRequest(message.requestId, message.message);
        }
        return;
      case 'ready':
        {
          if (
            managed.providerId &&
            message.providerId &&
            message.providerId !== managed.providerId
          ) {
            await this.appendLog(
              managed.sessionId,
              `Ignored ${message.providerId} ready event while linking ${managed.providerId}.`
            );
            return;
          }
          const session = await this.db.whatsAppSession.findUnique({
            where: { id: managed.sessionId },
            select: {
              whatsAppAccountId: true,
              wid: true,
              displayName: true,
              account: {
                select: {
                  id: true,
                  identityId: true,
                  wid: true,
                  phoneNumber: true,
                  displayName: true
                }
              }
            }
          });
          const providerId = message.providerId ?? managed.providerId ?? CONNECTION_PROVIDER_ID;
          let readyIdentity: SessionLinkerReadyIdentity;
          try {
            readyIdentity = sessionLinkerReadyIdentitySchema.parse(message.identity);
          } catch (error) {
            await this.failSession(
              managed,
              `Authenticated provider-ready identity evidence was invalid for ${message.botWid}: ${errorMessage(error)}`
            );
            return;
          }
          const normalizedBotWid = readyIdentity.match.ok
            ? readyIdentity.match.accountWid
            : readyIdentity.match.actual;
          const accountId = session?.account?.id ?? session?.whatsAppAccountId ?? managed.whatsAppAccountId;
          const account = session?.account ?? (accountId
            ? await this.db.whatsAppAccount.findUnique({
              where: { id: accountId },
              select: { id: true, identityId: true, wid: true, phoneNumber: true, displayName: true }
            })
            : null);
          if (account) {
            if (readyIdentity.accountId !== account.id) {
              await this.failSession(
                managed,
                `Provider-ready identity evidence targeted account ${readyIdentity.accountId ?? 'none'}, not selected account ${account.id}.`
              );
              return;
            }
            const match = readyIdentity.match;
            if (!match.ok) {
              await this.rejectMismatchedReady(managed, account, match.expected, match.actual);
              return;
            }
            const now = new Date();
            const readyDisplayName = cleanWhatsAppAccountDisplayName(message.displayName, match.phoneNumber, match.accountWid);
            const existingIdentityAccount = await this.db.whatsAppAccount.findUnique({
              where: { identityId: match.identityId },
              select: { id: true }
            });
            if (existingIdentityAccount && existingIdentityAccount.id !== account.id) {
              await this.failSession(
                managed,
                `WhatsApp identity ${match.accountWid} is already bound to WhatsApp account ${existingIdentityAccount.id}. Refusing to bind duplicate account ${account.id}.`
              );
              return;
            }
            if (message.provisionalCompanion) await adoptCompanion(this.db, managed.sessionId, account.id, match.phoneNumber);
            await this.db.whatsAppAccount.update({
              where: { id: account.id },
              data: {
                identity: { connect: { id: match.identityId } },
                wid: match.accountWid,
                ...(match.phoneNumber ? { phoneNumber: match.phoneNumber, phoneNumberVerifiedAt: now } : {}),
                ...(!cleanWhatsAppAccountDisplayName(account.displayName, match.phoneNumber, match.accountWid) && readyDisplayName ? { displayName: readyDisplayName } : {}),
                lastReadyAt: now
              }
            });
            await this.endOtherProviderLinks(account.id);
            await this.setProviderLinkStatus(managed, WhatsAppProviderLinkStatus.LINKED, {
              linkedWid: match.accountWid,
              lastReadyAt: now,
              lastError: null
            });
            await this.setState(managed.sessionId, WhatsAppSessionState.READY, {
              wid: match.accountWid,
              whatsAppAccountId: account.id,
              readyAt: now,
              lastError: null,
              clearQr: true,
              clearPairingCode: true
            });
          } else {
            if (readyIdentity.accountId !== null || !readyIdentity.match.ok) {
              await this.failSession(
                managed,
                'Provider-ready identity evidence did not match the unbound session.'
              );
              return;
            }
            if (
              session?.wid &&
              !isMockWid(session.wid) &&
              !await authoritativeAddressesMatch(this.identityAddresses, session.wid, message.botWid)
            ) {
              await this.failSession(managed, `WhatsApp session is bound to ${session.wid}, but current WhatsApp session is ${normalizedBotWid}. Refusing to link.`);
              return;
            }
            const account = await ensureWhatsAppAccountForResolvedIdentity(
              this.db,
              {
                identityId: readyIdentity.match.identityId,
                addressBookWid: readyIdentity.match.accountWid,
                ...(readyIdentity.match.phoneNumber
                  ? { phoneNumber: readyIdentity.match.phoneNumber }
                  : {})
              },
              message.displayName ?? session?.displayName
            );
            if (account?.id) {
              if (message.provisionalCompanion) await adoptCompanion(this.db, managed.sessionId, account.id, readyIdentity.match.phoneNumber ?? null);
              managed.whatsAppAccountId = account.id;
              await this.endOtherProviderLinks(account.id);
              await this.setProviderLinkStatus(managed, WhatsAppProviderLinkStatus.LINKED, {
                linkedWid: account.wid ?? normalizedBotWid,
                lastReadyAt: new Date(),
                lastError: null
              });
            }
            await this.setState(managed.sessionId, WhatsAppSessionState.READY, {
              wid: normalizedBotWid,
              whatsAppAccountId: account?.id ?? undefined,
              readyAt: new Date(),
              lastError: null,
              clearQr: true,
              clearPairingCode: true
            });
          }
          const completedPairingRequests = this.resolveSessionPairingCodeRequestsAsLinked(
            managed.sessionId,
            providerId
          );
          if (completedPairingRequests > 0) {
            await this.appendLog(
              managed.sessionId,
              'The WhatsApp connection became ready before its pairing-code request completed; no pairing code was needed.'
            );
          }
        }
        await this.appendLog(managed.sessionId, `WhatsApp session linked as ${message.botWid}.`);
        try {
          const bot = await this.accountRuntimes.createBotForLinkedSession(managed.sessionId);
          await this.appendLog(managed.sessionId, `Created bot ${bot.runtimeBindingId}; start it when ready.`);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await this.setState(managed.sessionId, undefined, { lastError: `Linked, but bot creation failed: ${detail}` });
          await this.appendLog(managed.sessionId, `Linked, but bot creation failed: ${detail}`);
        }
        return;
      case 'unpaired':
        if (managed.stopping) {
          await this.appendLog(managed.sessionId, `Cleared local auth after rejected link from ${message.previousWid}.`);
          return;
        }
        if (message.providerId && message.providerId !== CONNECTION_PROVIDER_ID) {
          // Not the WhatsApp connection: the account and its session stay as they are.
          await this.appendLog(managed.sessionId, `Ignored ${message.providerId} unpaired event while unlinking the WhatsApp connection.`);
          return;
        }
        await this.setProviderLinkStatus(managed, WhatsAppProviderLinkStatus.UNLINKED, {
          linkedWid: null,
          lastError: null
        });
        await this.setState(managed.sessionId, WhatsAppSessionState.UNLINKED, {
          wid: null,
          whatsAppAccountId: null,
          lastError: null,
          clearQr: true,
          clearPairingCode: true
        });
        await this.appendLog(managed.sessionId, `WhatsApp session unlinked from ${message.previousWid}.`);
        if (managed.forgetAfterUnlinked) {
          try {
            await this.deleteSessionRecord(managed.sessionId);
          } catch (error) {
            const failure = error instanceof Error ? error.message : String(error);
            await this.appendLog(managed.sessionId, `Failed to forget session after WhatsApp unlink: ${failure}`);
            await this.setState(managed.sessionId, undefined, { lastError: failure });
          }
        }
        return;
      case 'disconnected':
        await this.setState(managed.sessionId, WhatsAppSessionState.DISCONNECTED, {
          disconnectedAt: new Date(),
          lastError: message.reason,
          clearQr: true,
          clearPairingCode: true
        });
        await this.appendLog(managed.sessionId, `WhatsApp linker disconnected: ${message.reason}`);
        return;
      case 'log':
        await this.appendLog(managed.sessionId, message.message);
        return;
      case 'error':
        if (managed.forgetAfterUnlinked && isNoLinkedSessionAvailable(message.message)) {
          await this.appendLog(managed.sessionId, `No linked WhatsApp auth was available during forget; deleting local session record.`);
          await this.deleteSessionRecord(managed.sessionId);
          return;
        }
        await this.failSession(managed, message.message);
        return;
    }
  }

  private async handleExit(managed: ManagedSessionLink, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    const current = this.managed.get(managed.sessionId);
    if (current && current !== managed) {
      return;
    }
    if (current === managed) {
      this.managed.delete(managed.sessionId);
    }
    this.rejectSessionPairingCodeRequests(
      managed.sessionId,
      `WhatsApp linker exited before the pairing code request completed (code=${code ?? 'null'} signal=${signal ?? 'null'}).`
    );
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: managed.sessionId },
      select: { state: true, wid: true }
    });
    if (!session) {
      return;
    }
    const providerLink = await this.providerLinkForManaged(managed);
    const providerFinished = managed.mode === 'link'
      ? providerLink?.status === WhatsAppProviderLinkStatus.LINKED
        || providerLink?.status === WhatsAppProviderLinkStatus.MISMATCHED
        || providerLink?.status === WhatsAppProviderLinkStatus.ERROR
      : providerLink?.status === WhatsAppProviderLinkStatus.UNLINKED;
    const unboundSessionFinished = !providerLink && (
      session.state === WhatsAppSessionState.READY
      || session.state === WhatsAppSessionState.UNLINKED
      || session.state === WhatsAppSessionState.FAILED
    );
    if (providerFinished || unboundSessionFinished) {
      return;
    }
    if (managed.stopping) {
      await this.setState(managed.sessionId, WhatsAppSessionState.DISCONNECTED, {
        disconnectedAt: new Date()
      });
      return;
    }
    await this.failSession(
      managed,
      `Linker exited before the WhatsApp connection setup completed (code=${code ?? 'null'} signal=${signal ?? 'null'}).`
    );
  }

  private async failSession(managed: ManagedProviderTarget, message: string): Promise<void> {
    this.rejectSessionPairingCodeRequests(managed.sessionId, message);
    const existingLink = await this.providerLinkForManaged(managed);
    if (existingLink?.status === WhatsAppProviderLinkStatus.LINKED && existingLink.linkedWid) {
      await this.appendLog(
        managed.sessionId,
        `Preserved the linked WhatsApp connection status after linker failure: ${message}`
      );
    } else {
      await this.setProviderLinkStatus(managed, WhatsAppProviderLinkStatus.ERROR, {
        lastError: message
      });
    }
    await this.setState(managed.sessionId, WhatsAppSessionState.FAILED, {
      disconnectedAt: new Date(),
      lastError: message
    });
    await this.appendLog(managed.sessionId, `Linker failed: ${message}`);
  }

  private async rejectMismatchedReady(
    managed: ManagedSessionLink,
    account: LinkTargetAccount,
    expected: string,
    actual: string
  ): Promise<void> {
    const message = `Linked WhatsApp identity ${actual} does not match selected account ${account.displayName ?? formattedPhoneNumber(account.phoneNumber) ?? account.id}; expected ${expected}. Linking stopped; existing credentials were preserved.`;
    await this.setProviderLinkStatus(managed, WhatsAppProviderLinkStatus.MISMATCHED, {
      linkedWid: actual,
      lastError: message
    });
    managed.stopping = true;
    // A mismatched device may belong to another live account in the shared store.
    // Stopping this linker must never log out or delete that account's credentials.
    managed.child.send?.({ type: 'stop' });
    await this.setState(managed.sessionId, WhatsAppSessionState.FAILED, {
      disconnectedAt: new Date(),
      lastError: message,
      clearQr: true,
      clearPairingCode: true
    });
    await this.appendLog(managed.sessionId, `Linker rejected mismatched identity: ${message}`);
  }

  private registerPairingCodeRequest(
    sessionId: string,
    providerId: TransportProviderRuntimeId,
    requestId: string
  ): Promise<string> {
    const existing = [...this.pendingPairingCodeRequests.values()].find((pending) =>
      pending.sessionId === sessionId
    );
    if (existing) {
      throw new Error(`A ${existing.providerId} pairing code request is already in progress for this session.`);
    }
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingPairingCodeRequests.delete(requestId);
        reject(new Error(`Timed out waiting for ${providerId} to return a WhatsApp pairing code.`));
      }, PAIRING_CODE_REQUEST_TIMEOUT_MS);
      timeout.unref();
      this.pendingPairingCodeRequests.set(requestId, {
        sessionId,
        providerId,
        resolve,
        reject,
        timeout
      });
    });
  }

  private hasPendingPairingCodeRequest(sessionId: string): boolean {
    return [...this.pendingPairingCodeRequests.values()].some((pending) => pending.sessionId === sessionId);
  }

  private async recordDeferredPairingCodeFailure(
    sessionId: string,
    providerId: TransportProviderRuntimeId,
    error: unknown
  ): Promise<void> {
    const detail = errorMessage(error);
    if (await this.providerPairingAlreadyCompleted(sessionId, providerId)) {
      await this.appendLog(
        sessionId,
        'Ignored obsolete pairing-code failure because the WhatsApp connection is already linked.'
      ).catch(() => undefined);
      return;
    }
    await this.setState(sessionId, undefined, { lastError: detail }).catch(() => undefined);
    await this.appendLog(sessionId, `${providerId} pairing code request failed after it was accepted: ${detail}`).catch(() => undefined);
  }

  private resolvePairingCodeRequest(requestId: string, code: string): void {
    const pending = this.pendingPairingCodeRequests.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingPairingCodeRequests.delete(requestId);
    pending.resolve(code);
  }

  private resolveSessionPairingCodeRequestsAsLinked(
    sessionId: string,
    providerId: TransportProviderRuntimeId
  ): number {
    let completed = 0;
    for (const [requestId, pending] of this.pendingPairingCodeRequests) {
      if (pending.sessionId === sessionId && pending.providerId === providerId) {
        this.resolvePairingCodeRequest(requestId, '');
        completed += 1;
      }
    }
    return completed;
  }

  private rejectPairingCodeRequest(requestId: string, message: string): void {
    const pending = this.pendingPairingCodeRequests.get(requestId);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingPairingCodeRequests.delete(requestId);
    pending.reject(new Error(message));
  }

  private rejectSessionPairingCodeRequests(sessionId: string, message: string): void {
    for (const [requestId, pending] of this.pendingPairingCodeRequests) {
      if (pending.sessionId === sessionId) {
        this.rejectPairingCodeRequest(requestId, message);
      }
    }
  }

  private async providerPairingAlreadyCompleted(
    sessionId: string,
    providerId: TransportProviderRuntimeId
  ): Promise<boolean> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { whatsAppAccountId: true, wid: true }
    }).catch(() => null);
    if (!session?.whatsAppAccountId || !session.wid) {
      return false;
    }
    const link = await this.db.whatsAppProviderLink.findUnique({
      where: {
        whatsAppAccountId_providerId: {
          whatsAppAccountId: session.whatsAppAccountId,
          providerId
        }
      },
      select: { status: true, linkedWid: true }
    }).catch(() => null);
    return Boolean(
      link?.status === WhatsAppProviderLinkStatus.LINKED &&
      link.linkedWid &&
      await authoritativeAddressesMatch(this.identityAddresses, session.wid, link.linkedWid)
    );
  }

  private async targetAccountForSession(
    sessionId: string,
    requestedWhatsAppAccountId?: string | undefined
  ): Promise<LinkTargetAccount | null> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: {
        whatsAppAccountId: true,
        account: {
          select: {
            id: true,
            identityId: true,
            displayName: true,
            wid: true,
            phoneNumber: true
          }
        }
      }
    }).catch(() => null);
    const whatsAppAccountId = requestedWhatsAppAccountId ?? session?.whatsAppAccountId ?? session?.account?.id;
    if (!whatsAppAccountId) {
      return null;
    }
    const account = session?.account?.id === whatsAppAccountId
      ? session.account
      : await this.db.whatsAppAccount.findUnique({
        where: { id: whatsAppAccountId },
        select: {
          id: true,
          identityId: true,
          displayName: true,
          wid: true,
          phoneNumber: true
        }
      });
    if (!account) {
      throw Object.assign(new Error(`Unknown WhatsApp account ${whatsAppAccountId}.`), { statusCode: 404 });
    }
    if (session?.whatsAppAccountId !== account.id) {
      await this.db.whatsAppSession.update({
        where: { id: sessionId },
        data: { whatsAppAccountId: account.id }
      }).catch(() => undefined);
    }
    return account;
  }

  private async setProviderLinkStatus(
    managed: ManagedProviderTarget,
    status: WhatsAppProviderLinkStatus,
    data: {
      linkedWid?: string | null | undefined;
      lastReadyAt?: Date | null | undefined;
      lastError?: string | null | undefined;
    } = {}
  ): Promise<void> {
    const whatsAppAccountId = managed.whatsAppAccountId;
    if (!whatsAppAccountId) {
      return;
    }
    const providerId = managed.providerId ?? CONNECTION_PROVIDER_ID;
    const update = {
      whatsAppSessionId: managed.sessionId,
      role: 'primary',
      status,
      ...(data.linkedWid !== undefined ? { linkedWid: data.linkedWid } : {}),
      ...(data.lastReadyAt !== undefined ? { lastReadyAt: data.lastReadyAt } : {}),
      ...(data.lastError !== undefined ? { lastError: data.lastError } : {})
    };
    if (status === WhatsAppProviderLinkStatus.LINKED) {
      await this.db.whatsAppProviderLink.updateMany({
        where: {
          whatsAppAccountId,
          providerId: { not: providerId },
          role: 'primary'
        },
        data: { role: 'feature' }
      }).catch(() => undefined);
    }
    await this.db.whatsAppProviderLink.upsert({
      where: {
        whatsAppAccountId_providerId: {
          whatsAppAccountId,
          providerId
        }
      },
      create: {
        whatsAppAccountId,
        providerId,
        ...update
      },
      update
    }).catch(() => undefined);
  }

  private async providerLinkForManaged(managed: ManagedProviderTarget): Promise<SessionProviderLinkRow | null> {
    const whatsAppAccountId = managed.whatsAppAccountId;
    if (!whatsAppAccountId) {
      return null;
    }
    const providerId = managed.providerId ?? CONNECTION_PROVIDER_ID;
    return this.db.whatsAppProviderLink.findUnique({
      where: {
        whatsAppAccountId_providerId: {
          whatsAppAccountId,
          providerId
        }
      },
      select: {
        providerId: true,
        status: true,
        linkedWid: true,
        lastReadyAt: true,
        lastError: true
      }
    }).catch(() => null);
  }

  private async connectionAlreadyLinked(sessionId: string): Promise<boolean> {
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: {
        wid: true,
        readyAt: true,
        whatsAppAccountId: true,
        state: true,
        lastError: true
      }
    }).catch(() => null);
    if (!session) {
      return false;
    }
    // A device WhatsApp logged out keeps its saved WhatsApp ID; it is not linked, so pairing must not be skipped.
    if (session.wid && !whatsAppSessionLoggedOutReason(session)) {
      await this.markConnectionAlreadyLinked({
        sessionId,
        whatsAppAccountId: session.whatsAppAccountId,
        linkedWid: session.wid,
        lastReadyAt: session.readyAt ?? new Date()
      });
      return true;
    }
    return false;
  }

  /** A new WhatsApp connection link is a new device of the account: any other provider's stored link is over. */
  private async endOtherProviderLinks(whatsAppAccountId: string): Promise<void> {
    await this.db.whatsAppProviderLink.updateMany({
      where: {
        whatsAppAccountId,
        providerId: { not: CONNECTION_PROVIDER_ID },
        status: { not: WhatsAppProviderLinkStatus.UNLINKED }
      },
      data: {
        status: WhatsAppProviderLinkStatus.UNLINKED,
        linkedWid: null,
        lastError: null
      }
    });
  }

  private async markConnectionAlreadyLinked(input: {
    sessionId: string;
    whatsAppAccountId: string | null;
    linkedWid: string;
    lastReadyAt: Date;
  }): Promise<void> {
    if (!input.whatsAppAccountId) {
      return;
    }
    await this.setProviderLinkStatus(
      {
        sessionId: input.sessionId,
        whatsAppAccountId: input.whatsAppAccountId,
        providerId: CONNECTION_PROVIDER_ID
      },
      WhatsAppProviderLinkStatus.LINKED,
      {
        linkedWid: input.linkedWid,
        lastReadyAt: input.lastReadyAt,
        lastError: null
      }
    );
  }

  private async setState(sessionId: string, state?: WhatsAppSessionState | undefined, data: {
    wid?: string | null | undefined;
    whatsAppAccountId?: string | null | undefined;
    qrCodeJson?: Prisma.InputJsonValue | undefined;
    pairingCodeJson?: Prisma.InputJsonValue | undefined;
    lastQrAt?: Date | undefined;
    readyAt?: Date | undefined;
    disconnectedAt?: Date | undefined;
    lastError?: string | null | undefined;
    clearQr?: boolean | undefined;
    clearPairingCode?: boolean | undefined;
  } = {}): Promise<void> {
    try {
      await this.db.whatsAppSession.update({
        where: { id: sessionId },
        data: {
          ...(state !== undefined ? { state } : {}),
          ...(data.wid !== undefined ? { wid: data.wid } : {}),
          ...(data.whatsAppAccountId !== undefined
            ? { account: data.whatsAppAccountId ? { connect: { id: data.whatsAppAccountId } } : { disconnect: true } }
            : {}),
          ...(data.qrCodeJson !== undefined ? { qrCodeJson: data.qrCodeJson } : {}),
          ...(data.pairingCodeJson !== undefined ? { pairingCodeJson: data.pairingCodeJson } : {}),
          ...(data.lastQrAt !== undefined ? { lastQrAt: data.lastQrAt } : {}),
          ...(data.readyAt !== undefined ? { readyAt: data.readyAt } : {}),
          ...(data.disconnectedAt !== undefined ? { disconnectedAt: data.disconnectedAt } : {}),
          ...(data.lastError !== undefined ? { lastError: data.lastError } : {}),
          ...(data.clearQr ? { qrCodeJson: Prisma.JsonNull, lastQrAt: null } : {}),
          ...(data.clearPairingCode ? { pairingCodeJson: Prisma.JsonNull } : {})
        }
      });
    } catch (error) {
      if (isMissingWhatsAppSessionUpdateError(error)) {
        return;
      }
      throw error;
    }
  }

  private requireManaged(sessionId: string): ManagedSessionLink {
    const managed = this.managed.get(sessionId);
    if (!managed) {
      throw Object.assign(new Error('No active WhatsApp linking session.'), { statusCode: 409 });
    }
    return managed;
  }

  private async createGeneratedSession(displayName?: string | undefined): Promise<string> {
    const safeName = displayName?.trim() ? safeFileComponent(displayName).toLowerCase() : 'link';
    for (let attempt = 0; attempt < 8; attempt++) {
      const suffix = randomBytes(3).toString('hex');
      const id = `wa-${safeName}-${suffix}`;
      const existing = await this.db.whatsAppSession.findUnique({ where: { id }, select: { id: true } });
      if (!existing) {
        await this.db.whatsAppSession.create({
          data: {
            id,
            displayName: displayName?.trim() || null,
            localAuthPath: whatsappSessionLocalAuthPath(id)
          }
        });
        return id;
      }
    }
    throw new Error('Unable to generate a unique WhatsApp session ID.');
  }

  /**
   * Hands a provider's pairing code to the account's primary device, which types it into
   * Linked devices after proving the account. The code stays on the page as before: when the
   * device refuses or is unreachable, a person enters it by hand.
   */
  private async enterPairingCodeOnPrimaryDevice(
    managed: ManagedProviderTarget,
    providerId: TransportProviderRuntimeId | undefined,
    code: string
  ): Promise<void> {
    const client = this.primaryDevice;
    if (!client) return;
    const label = 'WhatsApp connection';
    const record = (outcome: PrimaryDeviceCodeEntry['outcome'], reason?: string) => {
      this.primaryDeviceEntries.set(managed.sessionId, {
        providerId: providerId ?? managed.providerId ?? null,
        at: Date.now(),
        outcome,
        ...(reason ? { reason } : {})
      });
    };
    record('entering');
    try {
      const session = await this.db.whatsAppSession.findUnique({
        where: { id: managed.sessionId },
        select: { whatsAppAccountId: true, account: { select: { phoneNumber: true } } }
      });
      let phoneNumber = session?.account?.phoneNumber ?? null;
      const accountId = session?.whatsAppAccountId ?? managed.whatsAppAccountId;
      if (!phoneNumber && accountId) {
        phoneNumber = (await this.db.whatsAppAccount.findUnique({ where: { id: accountId }, select: { phoneNumber: true } }))?.phoneNumber ?? null;
      }
      const number = primaryDeviceNumber(phoneNumber);
      if (!number) {
        record('refused', 'not-held');
        return;
      }
      await this.appendLog(managed.sessionId, `Entering the ${label} pairing code on the primary device.`);
      const result = await client.linkCode(number, code);
      if (result.result === 'entered') {
        record('entered');
        await this.appendLog(managed.sessionId, `The primary device entered the ${label} pairing code (${result.linkedDevices} linked devices listed).`);
        return;
      }
      record('refused', result.reason);
      const detail = result.reason === 'not-held'
        ? 'it does not hold this account'
        : `${result.reason}: ${result.message}`;
      await this.appendLog(managed.sessionId, `The primary device did not enter the ${label} pairing code (${detail}). Enter it on the account's primary device.`);
    } catch (error) {
      record('failed');
      await this.appendLog(
        managed.sessionId,
        `The primary device could not enter the ${label} pairing code: ${errorMessage(error)} Enter it on the account's primary device.`
      ).catch(() => undefined);
    }
  }

  private async appendLog(sessionId: string, message: string): Promise<void> {
    const text = normalizeLogLine(message);
    const current = await this.db.whatsAppSession.findUnique({
      where: { id: sessionId },
      select: { logs: true }
    });
    if (!current) {
      return;
    }
    try {
      await this.db.whatsAppSession.update({
        where: { id: sessionId },
        data: {
          logs: boundedLog(`${current.logs}${text}`)
        }
      });
    } catch (error) {
      if (isMissingWhatsAppSessionUpdateError(error)) {
        return;
      }
      throw error;
    }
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

  private async tryUnlinkAccountProviderBeforeDeletion(
    sessionId: string,
    providerId: TransportProviderRuntimeId,
    stopRunningRuntime: boolean,
    result: AccountProviderLogoutResult
  ): Promise<void> {
    try {
      result.attempted.push({ sessionId, providerId });
      await this.unlinkProvider(sessionId, {
        providerId,
        confirm: true,
        ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
      });
      await this.waitForManagedSession(sessionId, 60000);
      const session = await this.db.whatsAppSession.findUnique({
        where: { id: sessionId },
        select: { state: true, lastError: true }
      }).catch(() => null);
      if (session?.state === WhatsAppSessionState.FAILED) {
        throw new Error(session.lastError ?? `${providerId} logout failed.`);
      }
    } catch (error) {
      const detail = errorMessage(error);
      if (isProviderLogoutSkipReason(detail)) {
        result.skipped.push({ sessionId, providerId, reason: detail });
        await this.appendLog(sessionId, `Skipped ${providerId} provider logout during account deletion: ${detail}`).catch(() => undefined);
        return;
      }
      result.failed.push({ sessionId, providerId, error: detail });
      await this.appendLog(sessionId, `Failed ${providerId} provider logout during account deletion: ${detail}`).catch(() => undefined);
    }
  }

  private async waitForManagedSession(sessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.managed.has(sessionId)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for WhatsApp provider logout for ${sessionId}.`);
      }
      await sleep(500);
    }
  }
}

function normalizeLinkNewSessionInput(rawInput: unknown): LinkNewSessionInput {
  const input = isRecord(rawInput) ? rawInput : {};
  const displayName = String(input.displayName || input.whatsAppSessionDisplayName || '').trim();
  const phoneNumber = normalizePhoneNumber(input.phoneNumber);
  return {
    ...(displayName ? { displayName } : {}),
    ...(phoneNumber ? { phoneNumber } : {})
  };
}

function normalizePairingCodeInput(rawInput: unknown): PairingCodeInput {
  const input = isRecord(rawInput) ? rawInput : {};
  const phoneNumber = normalizePhoneNumber(input.phoneNumber);
  if (!phoneNumber) {
    throw new Error('The pairing number is required.');
  }
  return {
    providerId: normalizeConnectionProviderInput(input),
    phoneNumber,
    showNotification: input.showNotification !== false,
    waitForResult: input.waitForResult !== false,
    ...(input.resetAuth === true ? { resetAuth: true } : {}),
    ...(input.stopRunningRuntime === true ? { stopRunningRuntime: true } : {}),
    ...(typeof input.whatsAppAccountId === 'string' && input.whatsAppAccountId.trim()
      ? { whatsAppAccountId: input.whatsAppAccountId.trim() }
      : {})
  };
}

function normalizeStartLinkSessionInput(rawInput: unknown): StartLinkSessionInput {
  const input = isRecord(rawInput) ? rawInput : {};
  return {
    providerId: normalizeConnectionProviderInput(input),
    ...(input.resetAuth === true ? { resetAuth: true } : {}),
    ...(input.stopRunningRuntime === true ? { stopRunningRuntime: true } : {}),
    ...(typeof input.whatsAppAccountId === 'string' && input.whatsAppAccountId.trim()
      ? { whatsAppAccountId: input.whatsAppAccountId.trim() }
      : {})
  };
}

function normalizeProviderUnlinkInput(rawInput: unknown): { providerId: TransportProviderRuntimeId; confirm: true; stopRunningRuntime?: boolean | undefined } {
  const input = isRecord(rawInput) ? rawInput : {};
  if (input.confirm !== true) {
    throw new Error('Confirm is required to unlink the WhatsApp connection.');
  }
  return {
    providerId: normalizeConnectionProviderInput(input),
    confirm: true,
    ...(input.stopRunningRuntime === true ? { stopRunningRuntime: true } : {})
  };
}

/**
 * The bots no longer run WhatsApp Web. The `web` link is the operator console viewer's own linked device, which the
 * viewer links and logs out itself; the bot runtime cannot pair, unpair or log it out.
 */
const WEB_VIEWER_PROVIDER_ID = 'web';
const WEB_VIEWER_LINK_MESSAGE = 'WhatsApp Web is linked from the console viewer, not by the bot. Open the viewer to link it or log it out.';

/**
 * The provider a link, pairing-code or unlink request names: only the WhatsApp connection. `primaryProviderId` is what
 * pages before the single connection sent; it may only name the connection too. Anything else is refused.
 */
function normalizeConnectionProviderInput(input: Record<string, unknown>): TransportProviderRuntimeId {
  for (const raw of [input.primaryProviderId, input.providerId]) {
    const providerId = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!providerId || providerId === CONNECTION_PROVIDER_ID) {
      continue;
    }
    if (providerId === WEB_VIEWER_PROVIDER_ID) {
      throw Object.assign(new Error(WEB_VIEWER_LINK_MESSAGE), { statusCode: 400 });
    }
    throw Object.assign(
      new Error(`Unsupported WhatsApp connection: ${providerId}. WAAP links one WhatsApp connection per account, through whatsmeow.`),
      { statusCode: 400 }
    );
  }
  return CONNECTION_PROVIDER_ID;
}

function isProviderLogoutSkipReason(message: string): boolean {
  return /does not support .*unpair/i.test(message) ||
    /No linked WhatsApp (?:session|auth)/i.test(message) ||
    /link already absent/i.test(message);
}

function sessionView(session: {
  id: string;
  displayName: string | null;
  wid: string | null;
  authStrategy: string;
  localAuthPath: string;
  state: WhatsAppSessionState;
  qrCodeJson: Prisma.JsonValue | null;
  pairingCodeJson: Prisma.JsonValue | null;
  lastQrAt: Date | null;
  readyAt: Date | null;
  disconnectedAt: Date | null;
  lastError: string | null;
  logs: string;
  createdAt: Date;
  updatedAt: Date;
}, managed: ManagedSessionLink | undefined, pairingCodePending: boolean): unknown {
  return {
    whatsAppSessionId: session.id,
    displayName: session.displayName,
    wid: session.wid,
    authStrategy: session.authStrategy,
    localAuthPath: session.localAuthPath,
    state: session.state,
    active: Boolean(managed),
    activeProviderId: managed?.providerId ?? null,
    // One entry: the account's WhatsApp connection. Stored links of other providers are not shown.
    providers: [connectionView(session, managed)],
    qrCode: forConnection(session.qrCodeJson),
    pairingCode: forConnection(session.pairingCodeJson),
    pairingCodePending,
    lastQrAt: session.lastQrAt?.toISOString() ?? null,
    readyAt: session.readyAt?.toISOString() ?? null,
    disconnectedAt: session.disconnectedAt?.toISOString() ?? null,
    lastError: session.lastError,
    logs: session.logs,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString()
  };
}

/** The WhatsApp connection's link state, from the session: its WhatsApp ID, logout reason and running linker. */
function connectionView(
  session: { wid: string | null; state: WhatsAppSessionState; lastError: string | null },
  managed: ManagedSessionLink | undefined
): Record<string, unknown> {
  const active = connectionIsActive(managed);
  // Saved credentials are not a link once WhatsApp logged the device out (401/403/406): only linking again reconnects.
  const loggedOut = !active && session.wid ? whatsAppSessionLoggedOutReason(session) : null;
  const linked = Boolean(session.wid) && !loggedOut;
  return {
    providerId: CONNECTION_PROVIDER_ID,
    status: loggedOut ? 'logged_out' : connectionLinkStatus(Boolean(session.wid), active, managed?.mode),
    linked,
    active,
    canLink: !session.wid || Boolean(loggedOut),
    canRequestPairingCode: true,
    canUnlink: Boolean(session.wid),
    ...(session.wid ? { userWid: session.wid } : {}),
    message: loggedOut
      ? `WhatsApp logged this linked device out (${loggedOut}). Restarting the bot will not reconnect it: link the primary device again.`
      : linked ? 'The WhatsApp connection is linked.' : 'The WhatsApp connection is not linked.'
  };
}

/** A stored QR or pairing code, unless another provider left it. */
function forConnection(value: Prisma.JsonValue | null): Prisma.JsonValue | null {
  if (!isRecord(value) || value.providerId === undefined || value.providerId === null) {
    return value;
  }
  return value.providerId === CONNECTION_PROVIDER_ID ? value : null;
}

function connectionIsActive(managed: ManagedSessionLink | undefined): boolean {
  return Boolean(managed) && (!managed?.providerId || managed.providerId === CONNECTION_PROVIDER_ID);
}

function connectionLinkStatus(
  linked: boolean,
  active: boolean,
  mode: ManagedSessionLink['mode'] | undefined
): string {
  if (active && mode === 'unlink') {
    return 'unlinking';
  }
  if (active && mode === 'link') {
    return linked ? 'linked' : 'linking';
  }
  return linked ? 'linked' : 'unlinked';
}

async function authoritativeAddressesMatch(
  identityAddresses: Pick<IdentityAddressService, 'findByWid'>,
  expectedWid: string,
  actualWid: string
): Promise<boolean> {
  if (expectedWid === actualWid) {
    return true;
  }
  try {
    const [expectedIdentity, actualIdentity] = await Promise.all([
      identityAddresses.findByWid(expectedWid),
      identityAddresses.findByWid(actualWid)
    ]);
    return Boolean(
      expectedIdentity?.id &&
      actualIdentity?.id &&
      expectedIdentity.id === actualIdentity.id
    );
  } catch {
    return false;
  }
}

function activeStates(): WhatsAppSessionState[] {
  return [
    WhatsAppSessionState.STARTING,
    WhatsAppSessionState.UNLINKING,
    WhatsAppSessionState.QR_WAITING,
    WhatsAppSessionState.PAIRING_CODE_WAITING,
    WhatsAppSessionState.DISCONNECTED
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isNoLinkedSessionAvailable(message: string): boolean {
  return message.toLowerCase().includes('no linked whatsapp session was available to unlink');
}

function isMissingWhatsAppSessionUpdateError(error: unknown): boolean {
  if (!isRecord(error) || error.code !== 'P2025') {
    return false;
  }
  const meta = isRecord(error.meta) ? error.meta : {};
  if (meta.modelName !== undefined && meta.modelName !== 'WhatsAppSession') {
    return false;
  }
  if (typeof meta.cause !== 'string') {
    return true;
  }
  return meta.cause.includes('No record was found for an update') ||
    meta.cause.includes('Record to update not found');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMockWid(wid: string): boolean {
  return wid === 'bot@mock' || wid.endsWith('@mock');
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
