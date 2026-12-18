# PalhacoteCore semantic humour

PalhacoteCore starts in **Deterministic only** mode. Existing scopes, replies,
practice thresholds, exact reference fingerprints and humour boundaries use the
same paths. Semantic learning runs in the account runtime's archive worker and
uses the original human speaker's member and day for scoring. Two distinct
people reacting or replying can corroborate one remark. Their reactions add no
speaker votes.

## Activation

1. Apply the WAAP Prisma migrations as part of the normal release process.
2. In **Settings → AI Routing → Accounts and usage**, configure an OpenAI API account, a private Ollama
   API account, or both. An Ollama endpoint must end in `/api/chat` and serve a
   provisioned multilingual model. Disable **Use for conversational replies**
   on a classification-only account.
3. In the scope's **Personality** panel, enable conversation learning, choose
   source groups, and turn on **Recognise humour with AI**. The AI router picks
   the account. Set either cloud request limit to 0 to keep the scope's remarks
   on local accounts. Start in **Review** to collect observations and
   compare the evidence before switching to **Active**.

To check the effective route, open **Settings → AI Routing → Route preview** and
select the bot and scope. The **Humour recognition** row shows whether cloud
processing is allowed, the eligible accounts and any quota blocking the next request.

The account runtime must reach the endpoint. Its `localhost` is the container
itself. The local route accepts a private IP, a tailnet IP, or the private
service names documented in the provider adapter. Use a trusted Ollama server
with cloud features disabled. WAAP rejects public or redirected local endpoints
and cloud model tags. A key issued for Ollama's hosted API does not provision a
local server. WAAP does not install the server or download a model.

Cloud processing uses an enabled OpenAI API account on the official Responses
endpoint. It needs both cloud limits above 0 and a confirmation for that scope,
and remarks from before the confirmation are not sent. A request goes directly to cloud when the
local account is absent, unavailable or cooling down while cloud is ready. If
the local provider becomes unavailable during a request, the worker can try
cloud in the same pass. Validated ambiguous local results can also go to cloud.
Eligibility checks and both quota limits apply to every cloud dispatch. Invalid
output, objections and rejected candidates do not trigger escalation. Turning
recognition off, or allowing cloud processing, clears that scope's semantic
observations and cache. Changing accounts in AI Routing keeps them.
**Paused** stops processing and application. **Forget** clears the policy and
associated observations.

## Evidence and privacy

Only corroborated remarks in eligible group archives are considered. Source
visibility, group and bot identity, explicit objections and deterministic
sensitive-context rules are checked before inference and before saving evidence.
Providers receive only the remark and a linked, eligible setup when present,
with request-local IDs and no author or audience identifiers. The worker stores
archive IDs, a scoped fingerprint, verdict and practice labels. Evidence cards
retrieve excerpts from the eligible archive. Stale results are reconciled from
archive changes and bounded periodic rechecks. Archive data removed without a
change notification is picked up on the next recheck of the candidate.

## Operator-taught jokes

In a selected group, send a text through the bot account and use that same account to react to it with 😂 or 🤣. One demonstration can teach a style or timing immediately. The text and the mark may come from different manual surfaces. A live primary-phone envelope or an authenticated console send receipt proves each part independently. The console evidence identifies the demonstration as operator-taught and shows the original exchange while it is visible.

Review collects evidence for an operator to inspect. Active can use an abstract lesson in replies. Paused suspends learning. Changing the reaction, removing the message or expiring the source withdraws support when the learner rechecks it. Audience votes are evaluated separately. Group selection and requests for seriousness continue to apply.

## Limits and evaluation

The worker runs one request at a time per account runtime. Operators can limit
batch size, interval, UTC daily and monthly requests, UTC escalations, request
bytes, generated tokens, timeouts, retries, and retained exchanges. Request
quotas apply before provider dispatch and each retry spends another request.
The input byte cap includes the transport payload. Provider-reported token usage
is available in diagnostics for retained results. Provider billing and
provider-added tokens are outside WAAP's exact accounting.

The default archive lookback is zero. An explicit lookback has a seven-day cap
and reads at most sixteen bounded archive pages per scope on activation. A full
candidate store drops newly discovered work until space becomes available. When
a quota is exhausted, existing evidence can still be rechecked and deterministic
learning continues.

Use `tests/fixtures/palhacote-semantic-humour.json` for an initial pt-PT and
English comparison with human labels. For each language, measure precision and
recall over the same labels and count ambiguous or skipped items separately.
The automated suite uses mocks. Measure actual quality and runtime resource use
with the selected local model before activating it for replies.

Semantic similarity and embedding-based reference memory are deferred. Exact
reference fingerprints remain available.
