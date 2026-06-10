import { Worker } from 'bullmq';
import { loadConfig } from '../config';
import { logger } from '../logger';
import { createRedisConnection } from './queue';
import type { BotJob, JobType } from './jobTypes';

const config = loadConfig();
const connection = createRedisConnection(config);

const worker = new Worker<BotJob, void, JobType>(
  'bot-jobs',
  async (job) => {
    switch (job.data.type) {
      case 'poll.finalize':
        logger.info({ pollId: job.data.payload.pollId }, 'poll finalization requested');
        // TODO: Resolve PollManager with transport and finalize poll safely.
        break;
      case 'decisionPoll.reconcile':
        logger.info({ decisionPollId: job.data.payload.decisionPollId }, 'decision poll reconciliation requested');
        // TODO: Resolve DecisionPollManager with transport and reconcile WhatsApp poll readback.
        break;
      case 'calendar.regenerate':
        logger.info({ scopeId: job.data.payload.scopeId }, 'calendar regeneration requested');
        // Feeds are generated on request in the MVP.
        break;
      case 'piwigo.upload':
        logger.info({ uploadId: job.data.payload.uploadId }, 'Piwigo upload requested');
        // TODO: Load staged file and call PiwigoClient from the worker.
        break;
      case 'outbox.send':
        logger.info({ limit: job.data.payload.limit }, 'outbox send requested');
        // TODO: Inject transport adapter and call OutboxService.sendPending.
        break;
      case 'group.capabilityCheck':
        logger.info({ chatId: job.data.payload.chatId }, 'group capability check requested');
        // TODO: Inject transport adapter and persist GroupCapabilitySnapshot.
        break;
    }
  },
  { connection }
);

worker.on('completed', (job) => logger.info({ jobId: job.id, name: job.name }, 'job completed'));
worker.on('failed', (job, error) => logger.error({ jobId: job?.id, error }, 'job failed'));

process.on('SIGINT', () => {
  void worker.close();
});
