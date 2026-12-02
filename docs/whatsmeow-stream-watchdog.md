# Whatsmeow stream watchdog

The daemon emits a complete SSE heartbeat every 25 seconds. The account runtime reads frames independently of message handlers. A 75-second gap aborts the read and reconnects; three consecutive failed streams request a bot process restart. The daemon records at most three authorized watchdog restarts per account in any rolling hour. The account runtime supervisor starts a new bot process only for the watchdog exit code. Once the limit is reached, ingress stays halted and `/ready` returns 503.

The daemon inserts ordinary inbound message observations into `whatsmeow.wabp_inbound_messages` before publishing their SSE notification. The bot fetches pending rows after its ingress gate opens, starts one receipt at a time, and acknowledges only after handling finishes. A completed receipt is never replayed. A suppressed receipt records why operational handling was skipped. A started receipt left by a crashed process, a handler error or timeout, and any message older than 15 minutes remain available for manual review. The bot does not automatically retry these uncertain messages because the handler may already have sent a poll or performed another action.

Completed and suppressed rows are deleted 30 days after they finish (checked at most hourly, during the drain); rows waiting for review are never deleted automatically.

The daemon excludes credential and one-time-code text, view-once or ephemeral messages, and private media from this replay store. Excluded messages travel only over the live SSE stream. The durable store contains normal message text and should retain the same database access controls and backup protections as the rest of the WhatsApp account data.

The local daemon exposes `GET /v1/messages/pending` (ordered rows and pending/review counts), `GET /v1/messages/review` (review rows and event payloads), and receipt endpoints for start, acknowledge, review, and requeue. Requeue applies only when the runtime gate refused the handler before it ran. Watchdog evidence is in `whatsmeow.wabp_stream_watchdog_incidents`: kind, last heartbeat and event timestamps, last event ID, active delivery ID and stage, recovery outcome, and creation time. Investigate review rows and outbound receipts together before manually acting on a message.

The watchdog begins at the Go daemon boundary. It cannot prove that WhatsApp delivered an upstream event. Compare the last heartbeat, last received event, and daemon connection state when diagnosing a new gap.
