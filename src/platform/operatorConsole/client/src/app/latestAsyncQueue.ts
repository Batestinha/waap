export interface LatestAsyncQueue<T, R> {
  enqueue: (value: T, run: (value: T) => Promise<R>) => Promise<R>;
  isRunning: () => boolean;
  waitForIdle: () => Promise<void>;
}

export interface StructuralMutationBarrier {
  allowsRoutineWork: () => boolean;
  run: <R>(cancelScheduledRoutineWork: () => void, mutation: () => Promise<R>) => Promise<R>;
}

interface PendingJob<T, R> {
  value: T;
  resolve: Array<(result: R) => void>;
  reject: Array<(error: unknown) => void>;
}

export function createLatestAsyncQueue<T, R>(): LatestAsyncQueue<T, R> {
  let running = false;
  let pending: PendingJob<T, R> | undefined;
  let latestRun: ((value: T) => Promise<R>) | undefined;
  let idleWaiters: Array<() => void> = [];

  const drain = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    try {
      while (pending) {
        const job = pending;
        pending = undefined;
        const run = latestRun;
        try {
          if (!run) {
            throw new Error('Latest async queue has no save handler.');
          }
          const result = await run(job.value);
          job.resolve.forEach((resolve) => resolve(result));
        } catch (error) {
          job.reject.forEach((reject) => reject(error));
        }
      }
    } finally {
      running = false;
      const waiters = idleWaiters;
      idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  };

  return {
    enqueue(value, run) {
      latestRun = run;
      const promise = new Promise<R>((resolve, reject) => {
        if (pending) {
          pending.value = value;
          pending.resolve.push(resolve);
          pending.reject.push(reject);
          return;
        }
        pending = { value, resolve: [resolve], reject: [reject] };
      });
      void drain();
      return promise;
    },
    isRunning() {
      return running;
    },
    waitForIdle() {
      if (!running && !pending) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    }
  };
}

export function createStructuralMutationBarrier(queue: Pick<LatestAsyncQueue<unknown, unknown>, 'waitForIdle'>): StructuralMutationBarrier {
  let blockedRoutineWork = 0;
  let structuralTail = Promise.resolve();

  return {
    allowsRoutineWork() {
      return blockedRoutineWork === 0;
    },
    run<R>(cancelScheduledRoutineWork: () => void, mutation: () => Promise<R>): Promise<R> {
      blockedRoutineWork += 1;
      try {
        cancelScheduledRoutineWork();
      } catch (error) {
        blockedRoutineWork -= 1;
        return Promise.reject(error);
      }

      const execution = structuralTail.then(async () => {
        await queue.waitForIdle();
        return mutation();
      });
      structuralTail = execution.then(() => undefined, () => undefined);
      return execution.finally(() => {
        blockedRoutineWork -= 1;
      });
    }
  };
}
