# Dedicated Outbox Delivery

PostgreSQL is authoritative for outbound delivery. Redis/BullMQ contains only idempotent wake hints:

- `bot-jobs.<runtimeBindingId>` runs flow, capability, contact, and plugin work. Retained `outbox.send` jobs only forward a wake during rolling upgrades.
- `outbox-jobs.<runtimeBindingId>` runs one message per turn with worker concurrency one.
- A persisted row enqueue uses a stable wake key derived from its outbox ID. Startup, reconnect, continuation, retry, and legacy-forward wakes are also idempotent.

## Selection And Retry Policy

Command responses and outbox-backed plugin actions executed synchronously by that command are `INTERACTIVE`. Hook, scheduler, startup/recovery, and later plugin-job output defaults to `BACKGROUND`.

The selector prefers interactive rows, uses `createdAt` then `id` as deterministic FIFO order inside a class, and grants a waiting background row the next turn after eight consecutive interactive sends. A restart reconstructs that fairness state from recent sent rows. Each worker turn claims one row, performs one transport send, persists the result, retains the 750 ms post-send pause after success, and yields.

A private message that the account's [private message safety](private-message-safety.md) limits hold is not a failure. Nothing is sent and the attempt is given back. The row waits as `RETRYING` until the hold ends, and later messages to the same chat wait behind it, so their order holds. Past its `deliverBy` deadline it goes to its fallback group, or is dropped. With a crew, the employer may hand a background private message to a worker bot that can send it sooner (see [crews](account-runtime-isolation.md#crews-employer-and-worker-bots)).

Failed provider sends persist a retry time 60 seconds after failure. Automatic delivery stops after five attempts. Rows with a future retry time are not selectable, while legacy retry rows with no time are immediately eligible. Manual retry changes `FAILED` to `PENDING`, retains the attempt history, clears the retry time, audits the action, and wakes the dedicated queue.

## Ownership And Lifecycle

Both the account runtime and standalone worker create, recover, report, start, and close the general queue and dedicated outbox queue. They are alternative owners: never run them concurrently for the same runtime binding or WhatsApp linked-device session. Use an isolated binding to verify the standalone worker, or stop the account runtime first. Preserve PostgreSQL, Redis, WhatsApp auth, media, plugin, log, temporary and backup volumes (and any retired Tailscale state) during rebuilds.

Structured delivery-turn logs include the queue and wake IDs, delivery class, `createdAt`-to-result dwell, attempt count, result, remaining eligible count, and next retry time where applicable. They do not include payload text. Runtime assistant diagnostics expose general-job and outbox-queue counts separately.

## Rollout Verification

1. Apply the Prisma migration and rebuild/recreate each affected repository-owned image without changing the Compose project or deleting volumes.
2. Verify the account runtime `/ready` endpoint, both queue names/counts, startup recovery logs, and structured delivery logs.
3. Send safe self-chat commands sequentially and stop immediately if the provider reports throttling. Do not create a command burst.
4. After at least 20 successful first-attempt interactive rows, run:

   ```bash
   docker compose run --rm operator-console npm run outbox:latency -- --since <deployment-iso-time> --min-samples 20 --max-p95-ms 3000
   ```

5. Verify the standalone worker only against an isolated runtime binding, or after stopping the account runtime that owns the session.

Provider outages, retries, command execution time, and bursts with already-pending interactive messages are outside the healthy-transport dwell target. Provider failures must instead produce `RETRYING` with a future `nextAttemptAt`, then `FAILED` after the fifth unsuccessful attempt.
