import type { AppConfig } from '../../config/runtimeConfig';
import { createOutboxDeliveryQueue } from '../../outbox/outboxDeliveryQueue';
import { createAssistantContinuationQueue, createJobQueue } from '../../jobs/queue';
import { deferJob, DurableJobQueue, launchDurableJobs, runJobStep, startDurableWorker, type DurableWorkerOptions } from '../../jobs/durableQueue';
import { assertOpenFunctionsRetained, clearPluginDurableFunctions, pluginDurable, pluginRunQueueName, registerPluginDurableFunctions, startPluginRuns } from '../../jobs/pluginRuns';
import type { Channel } from './channel';
import type { Dispatch } from './dispatch';
import { runInWorker } from './durable';

export interface Registrations {
  queues: Array<[string, DurableWorkerOptions]>;
  functions: Array<[string, string]>;
  priority: string[];
}

export async function launchHostQueues<T extends { channel: Channel }>(config: AppConfig, dispatch: Dispatch<T>, busy: () => boolean) {
  const id = config.RUNTIME_BINDING_ID;
  const queues = [createJobQueue(config), createAssistantContinuationQueue(config), createOutboxDeliveryQueue(config)];
  await launchDurableJobs({ executorId: 'wabp:' + id, queues: [...queues.flatMap(queue => queue.queueNames), pluginRunQueueName(id)] });
  await startPluginRuns(id);
  const started = new Set<string>();
  return {
    connect(channel: Channel, allowed: () => boolean) {
      channel.handle('call', (pluginId, name, key, input, options) => {
        if (!allowed()) throw new Error('Cannot start a durable call from an inactive plugin worker');
        return pluginDurable(pluginId, id).call(name, key, input, options);
      });
    },
    async prepare(registrations: Registrations) {
      await assertOpenFunctionsRetained(registrations.functions);
      for (const [name, options] of registrations.queues) {
        if (started.has(name)) continue;
        if (!queues.some(queue => queue.name === name)) throw new Error('Unexpected bot queue ' + name);
        const queue = new DurableJobQueue(name);
        await startDurableWorker(queue, async job => {
          // Match botJobProcessor's recorded DBOS result so upgrades and rollbacks replay it correctly.
          const outcome = await runJobStep(job, () => dispatch.run(async ({ channel }) => {
            const { getState, remove, ...data } = job;
            const retryAt = await channel.call<number | undefined>('job', data);
            return retryAt === undefined ? {} : { retryAt };
          }));
          if (outcome?.retryAt !== undefined) await deferJob(queue, job, outcome.retryAt);
        }, { ...options, interactiveActive: busy });
        started.add(name);
      }
    },
    commit(registrations: Registrations) {
      clearPluginDurableFunctions();
      for (const [pluginId, name] of registrations.functions) {
        registerPluginDurableFunctions(pluginId, {
          [name]: (run, input) => runInWorker(dispatch, pluginId, name, run, input)
        });
      }
    }
  };
}
