# Private message safety

WhatsApp restricts accounts whose private messages look like bulk or automated messaging. The signs
are many people messaged first, identical texts and bursts. A restriction stops the account from
starting chats for 24 hours or more, and it can remove the account's linked devices, which takes the
bot offline until someone re-links it. On 2026-11-30 a late welcome (about 200 private messages, mostly
to people who had never written to the bot) plus a correction burst got the maintainers' bot account
restricted in under two hours.

So every private message passes an account-wide guard **before** any WhatsApp provider is called. The
guard doesn't depend on who sends: plugins, flows, the assistant, operator console sends and scripts
are all held to it. It lives in the transport router (`src/platform/transport/privateMessageSafety.ts`),
the one path every transport method takes.

## Who counts as what

| Audience | Who | Limits |
| --- | --- | --- |
| Contact | The person has written to the bot privately at least once (archived private message). | Spacing only. |
| Requester | The person invoked a command or the assistant in the last 6 hours, but never wrote privately. | Spacing and the hourly limit. |
| Newcomer | The person joined or was added to a group the bot manages or enrolled, within the newcomer window (default 24 hours). | Spacing, the hourly limit and the daily newcomer budget (Standard: 15). |
| First contact | Everyone else. | Every limit, and a pause after rate limits. |

Group chats, broadcast lists and newsletters aren't private messages and aren't limited here (group
operations have their own traffic governor).

## Defaults: Standard

Very slow on purpose: a slow bot is better than a restricted one.

- At most **3 people messaged first per rolling 24 hours**, at least **20 minutes** apart.
- At most **3 messages per first contact per 24 hours**. A multi-part welcome fits; follow-ups wait.
- At most **20 messages per hour** to people who never wrote privately (requesters and first contacts).
- **2 s plus up to 2 s** between any two private messages.
- When WhatsApp rate-limits a private message, **first contacts stop for 6 hours**. Repeats double the
  pause, up to 24 hours.

The Cautious and Extra cautious presets on Settings → **Delivery** (formerly the Traffic policy page) are slower still: 2 and 1 first
contacts a day. Every value is editable per account within hard bounds, for example at most 20 first
contacts a day, so no setting makes the account fast. `firstContactsPerDay: 0` stops first contacts
entirely, which suits a recently restricted account.

## What a held message does

Nothing is sent. The router throws `PrivateMessageHeldError` (`code: 'private_message_held'`) with
`retryAt` and a `reason`:
- `throttle-pause`
- `hourly-limit`
- `first-contact-daily-limit`
- `newcomer-daily-limit`
- `first-contact-spacing`
- `per-contact-daily-limit`
- `spacing`
- `safety-unavailable`

- **Outbox messages** (plugin `message.sendText`, polls, operator sends) wait. The row keeps its
  attempts, retries at `retryAt`, and later messages to the same chat wait behind it, so a multi-part
  message keeps its order. The first hold of a row is audited as `outbox.private_message_held`.
- **Direct sends** get the error. A durable feature should send through the outbox, or retry from its
  own schedule.
- Spacing shorter than 15 s is waited out inline, so replies to contacts just arrive a little later.

If the shared state in Redis can't be read, contacts still get replies and everyone else is held for
5 minutes.

## Paced delivery for plugins

Plugins never pace private messages themselves: they queue them, and WABP sends each one as soon as
the account's limits allow. A burst of 60 welcomes simply takes as long as the budget needs.

- Queue with `message.sendText` and an `idempotencyKey` (one per recipient and purpose), so a re-run
  never sends twice.
- **`deliverBy`** (Core API 0.3.42, ISO time): when a message is still held and the hold would end
  after this time, it isn't worth sending late. WABP then posts it in `privateDeliveryFallback`'s
  group with the person mentioned, or drops it if there is no fallback. Either way the row fails
  with a clear reason and is audited as `outbox.private_message_expired`.
- **`privateDeliveryStatus(scopeId, keys)`** (hook context, Core API 0.3.42) reads where the
  plugin's own messages stand: `queued`, `held` (with `nextAttemptAt`), `retrying`, `sent`, `failed`,
  `fell-back`, `expired` or `unknown`. A panel can show progress without the plugin keeping its own
  copy. It reads only rows that plugin queued in that scope.

Worker bots spread a burst over several accounts on top of this queue: the employer hands a background
private message to a crew worker whose own limits allow a send now (see
[crews](account-runtime-isolation.md#crews-employer-and-worker-bots)). Each account keeps its own limits,
and plugins don't change.

## Designing features with this in mind

- Prefer one message in a group over many private messages. A late welcome or an update notice
  belongs in the scope's group.
- Let people start the private chat (for example, "send /help to the bot"). Once they've written,
  replying is cheap.
- Never follow a private campaign with a second burst (corrections, reminders). Correct it in the
  group, or spread it over days.
