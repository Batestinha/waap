import { PluginHandlerInterrupted, TransportIngressClosedError } from '../../transport/transportErrors';
import { exitAfterDisconnect } from '../../db/exitAfterDisconnect';
import { fork, type ChildProcess } from 'node:child_process';
import type { PluginRuntimeRevision, PrismaClient } from '@prisma/client';
import type { AppConfig } from '../../config/runtimeConfig';
import { logger } from '../../logging/logger';
import type { TransportAdapter, TransportEventHandlers, TransportMessageObservation } from '../../transport/transportTypes';
import { serveTransport } from '../../transport/pluginWorkerTransport';
import { shutdownDurableJobs, pruneDurableJobs } from '../../jobs/durableQueue';
import { prunePluginRuns } from '../../jobs/pluginRuns';
import { takeOverStopSignals } from '../../../runtime/accountRuntime/stopSignals';
import { PluginRuntimeRevisionService, type MarkPluginRuntimeActiveInput } from '../runtime/pluginRuntimeRevisionService';
import { loadInstalledPluginRuntimeFingerprint } from '../runtime/pluginRuntimeActivationSession';
import { bounded, Channel, deferred } from './channel';
import { Dispatch, DispatchUnavailable } from './dispatch';
import { listenForWorkers } from './http';
import { launchHostQueues, type Registrations } from './queues';

interface Worker {
  child: ChildProcess;
  channel: Channel;
  done: Promise<void>;
  port?: number;
  key?: string;
  generation?: string;
  admitted: boolean;
  registered: boolean;
  retired: boolean;
  events: Set<string>;
  settled(): Promise<unknown>;
}

interface Options {
  entry: string;
  config: AppConfig;
  db: PrismaClient;
  transport: TransportAdapter;
  activate(priority: Set<string>): void;
  message?: (observation: TransportMessageObservation, operate: <T>(...args: unknown[]) => Promise<T>) => Promise<void>;
}

export async function supervise(options: Options) {
  const { config, transport, db } = options;
  const revisions = new PluginRuntimeRevisionService(db);
  const dispatch = new Dispatch<Worker>();
  let active: Worker | undefined;
  let candidate: Worker | undefined;
  let stopping = false;
  let connected = false;
  const live = new Set<Worker>();
  let interactive = 0;
  let crashes = 0;
  const queues = await launchHostQueues(config, dispatch, () => interactive > 0);
  const server = options.message ? await listenForWorkers(config, dispatch) : undefined;
  const prune = setInterval(() => {
    void Promise.all([pruneDurableJobs(), prunePluginRuns()]).catch(error => logger.warn({ error }, 'Queue pruning failed'));
  }, 6 * 3600_000);
  prune.unref();

  const handlers: TransportEventHandlers = {};
  const forward = (name: keyof TransportEventHandlers, args: unknown[]) => dispatch.run(async worker => {
    if (worker.events.has(name)) await worker.channel.call('event:' + name, ...args);
  });
  const admit = options.message;
  if (admit) handlers.onMessage = async observation => {
    await admit(observation, <T>(...args: unknown[]) => dispatch.run(async worker => {
      interactive++;
      try { return await worker.channel.call<T>('operate', ...args); }
      catch (error) {
        if (error instanceof TransportIngressClosedError) throw error;
        throw new PluginHandlerInterrupted(error);
      } finally { interactive--; }
    }, 10_000).catch(error => {
      // No handler ever entered. Release the claim so the provider can safely requeue.
      if (error instanceof DispatchUnavailable) throw new TransportIngressClosedError();
      throw error;
    }));
  };

  function retire(worker: Worker) {
    if (worker.retired) return;
    worker.retired = true;
    worker.admitted = false;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
    worker.child.kill('SIGTERM');
    const kill = setTimeout(() => {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
    }, 15_000);
    kill.unref();
    void worker.done.then(() => clearTimeout(kill));
  }

  async function checkTarget(target: PluginRuntimeRevision) {
    const current = await revisions.current();
    if (stopping || current?.revision !== target.revision || current.activateAfter.getTime() > Date.now() ||
        current.desiredFingerprint !== target.desiredFingerprint ||
        await loadInstalledPluginRuntimeFingerprint(db) !== target.desiredFingerprint)
      throw new Error('Plugin inventory changed during preparation');
  }

  function recover() {
    if (stopping || active || candidate) return;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(crashes++, 6));
    setTimeout(() => { if (!stopping && !active && !candidate) launch(); }, delay);
  }

  function launch(target?: PluginRuntimeRevision): Promise<void> {
    const old = active;
    const ready = deferred();
    const exit = deferred();
    // On POSIX, the worker and its helpers get a private process group. Normal
    // retirement signals only Node, so it can still use Prisma while draining.
    const privateGroup = process.platform !== 'win32';
    const child = fork(options.entry, [], {
      detached: privateGroup,
      serialization: 'advanced', env: { ...process.env, WAAP_PLUGIN_WORKER: '1', WAAP_PLUGIN_STAGE: target ? String(target.revision) : '' }
    });
    // A crash or forced kill skips $disconnect. Reap any remaining helpers at
    // the leader's exit, before waiting for IPC closure or recording retirement.
    const group = child.pid;
    if (privateGroup && group && group > 1) child.once('exit', () => {
      try { process.kill(-group, 'SIGKILL'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          logger.error({ error, group }, 'Failed to stop plugin worker helpers');
        }
      }
    });
    const channel = new Channel(child);
    let preparing = false;
    const worker: Worker = { child, channel, done: exit.promise, admitted: !target, registered: false, retired: false,
      events: new Set(), settled: serveTransport(channel, transport, () => worker.admitted && !worker.retired,
        () => preparing && !worker.retired) };
    live.add(worker);
    candidate = worker;
    queues.connect(channel, () => worker.admitted && !worker.retired);
    let expired = false;
    let committing = false;
    const committed = deferred();
    let handoverEnd = 0;
    let attached = false;
    let deadline: NodeJS.Timeout | undefined;
    function abort(reason: Error) {
      if (candidate !== worker || committing) return;
      expired = true;
      clearTimeout(deadline);
      candidate = undefined;
      retire(worker);
      if (old && active === old && !stopping) {
        old.admitted = true;
        dispatch.open(old);
      }
      ready.reject(reason);
    }
    if (old) channel.handle('stageFailed', (reason: string) => abort(new Error(reason)));
    if (old) deadline = setTimeout(() => abort(new Error('Worker preparation timed out')), 120_000);
    let registration: Promise<void> | undefined;
    channel.handle('register', (key: string, generation: string) => {
      if (worker.key || candidate !== worker || (old && old.key !== key)) throw new Error('Invalid worker registration');
      worker.key = key;
      worker.generation = generation;
      if (old?.generation) {
        registration = revisions.registerCandidate(key, old.generation, generation).then(() => { worker.registered = true; });
        return registration;
      }
      worker.registered = true;
      return undefined;
    });
    channel.handle('listen', (port: number) => { worker.port = port; });
    channel.handle('attach', async (events: string[]) => {
      if (attached || !worker.key || candidate !== worker || stopping) throw new Error('Invalid worker attachment');
      attached = true;
      worker.events = new Set(events);
      if (target && old) {
        await checkTarget(target);
        if (expired || active !== old) throw new Error('Worker no longer current');
        clearTimeout(deadline);
        handoverEnd = Date.now() + 5_000;
        deadline = setTimeout(() => abort(new Error('Plugin handover exceeded five seconds')), 5_000);
        await dispatch.drain(4_000);
        if (expired || active !== old) throw new Error('Worker no longer current');
        old.admitted = false;
        await old.settled();
        if (expired) throw new Error('Worker handover expired');
        preparing = true;
      } else if (!connected) {
        dispatch.open(worker);
        for (const name of events as (keyof TransportEventHandlers)[]) {
          if (name !== 'onMessage') handlers[name] = (...args: unknown[]) => forward(name, args);
        }
        await transport.start(handlers);
        connected = true;
        return;
      }
      const wid = await transport.getCurrentBotWid();
      if (!wid) throw new Error('Waiting for verified account identity');
      await channel.call('event:onReady', wid);
    });
    channel.handle('ready', async (input: MarkPluginRuntimeActiveInput, registrations: Registrations) => {
      if (!attached || committing || input.processInstanceId !== worker.generation || input.consumerKey !== worker.key || candidate !== worker)
        throw new Error('Stale worker activation');
      try { await queues.prepare(registrations); }
      catch (error) {
        abort(error instanceof Error ? error : new Error('Queue preparation failed'));
        throw error;
      }
      if (expired || stopping || candidate !== worker) throw new Error('Worker handover expired');
      committing = true;
      try {
        if (target && old?.generation) {
          if (active !== old || target.revision !== input.loadedRevision) throw new Error('Worker superseded');
          const remaining = handoverEnd - Date.now();
          if (remaining < 200) throw new Error('Insufficient time to commit plugin handover');
          await revisions.promoteWorker(old.generation, input, remaining);
        } else await revisions.markActive(input);
        preparing = false;
        worker.admitted = true;
        queues.commit(registrations);
        options.activate(new Set(registrations.priority));
        clearTimeout(deadline);
        candidate = undefined;
        active = worker;
        crashes = 0;
        dispatch.open(worker);
        if (old) retire(old);
        logger.info({ revision: input.loadedRevision, workerPid: child.pid }, 'Plugin worker activated');
        ready.resolve();
      } catch (error) {
        committing = false;
        abort(error instanceof Error ? error : new Error('Failed to commit worker activation'));
        throw error;
      } finally { committing = false; committed.resolve(); }
    });
    channel.handle('replace', async (revision: PluginRuntimeRevision) => {
      if (stopping || active !== worker || candidate) throw new Error('Plugin worker not available for replacement');
      await checkTarget(revision);
      return launch(revision);
    });
    const exited = async () => {
      channel.close();
      clearTimeout(deadline);
      // A child can die while PostgreSQL is committing its ownership change.
      if (committing) await committed.promise;
      if (active === worker || dispatch.current === worker) dispatch.pause();
      if (active === worker) active = undefined;
      if (candidate === worker) abort(new Error('Plugin worker exited during activation'));
      await registration?.catch(() => undefined);
      if (worker.registered && worker.key && worker.generation) {
        await worker.settled();
        await revisions.markStopped(worker.key, worker.generation)
          .catch(error => logger.warn({ error }, 'Worker exit acknowledgement failed'));
      }
      live.delete(worker);
      exit.resolve();
      recover();
    };
    child.once('error', error => {
      logger.warn({ error }, 'Plugin worker error');
      abort(error);
    });
    child.once('disconnect', () => {
      if (dispatch.current === worker) dispatch.pause();
      retire(worker);
    });
    child.once('close', () => { void exited(); });
    if (!old) void ready.promise.catch(error => logger.warn({ error }, 'Plugin worker unavailable'));
    return ready.promise;
  }

  takeOverStopSignals(() => {
    if (stopping) return;
    stopping = true;
    clearInterval(prune);
    server?.close();
    void (async () => {
      // Leave room inside the container's 30-second stop window for child exit and transport shutdown.
      await dispatch.drain(8_000).catch(() => undefined);
      dispatch.stop();
      const workers = [...live];
      for (const worker of workers) retire(worker);
      await bounded(Promise.all(workers.map(worker => worker.done)), 16_000, 'Worker shutdown').catch(() => undefined);
      await transport.stop();
      await shutdownDurableJobs();
    })().catch(error => logger.warn({ error }, 'Bot shutdown failed')).finally(() => exitAfterDisconnect(db, 0));
  });
  void launch();
}
