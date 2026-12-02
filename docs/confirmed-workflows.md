# Confirmed assistant tasks and poll consequences

The AI Assistant prepares a concrete interpretation of an action request before executing it. Only the requester can confirm that proposal. The legacy `requireConfirmation` setting cannot disable this gate. Read-only commands and tools remain immediate. The command router uses the requester’s current permissions, normal command guards, and resolved targets for both preparation and execution.

In a private chat, a proposal for one command uses a plain-language description. After confirmation, if the proposal leaves the menu answers to the requester, the assistant runs the exact command directly. Any menu it opens uses the plugin’s own prompts and confirmation rules. For tasks where the assistant is supplying menu answers, it advances the sessions and prompts owned by the task using their current choices, input validation, revisions and completion handlers. An input that differs from the approved specification requires a revised proposal. Async business operations expose completion receipts so a queued publication is reported as pending.

`maxWorkflowTurns` defaults to 32 and accepts up to 128. Three unsuccessful or repeated attempts pause a turn. Tasks, proposals, approvals and operation receipts survive restarts; internal resumes reuse the original quota reservation. Assistant continuations use the account runtime's dedicated queue because that process owns its command and tool registrations. General workers execute declared action graphs and forward assistant continuations to their owning queue.

Clarification answers and corrections are saved before queueing model work. Redelivery of the same message does not append it again, and a stale worker cannot answer its own clarification. Each new answer replaces the pending input and carries a bounded conversation snapshot; permissions and actor identity are resolved again by the worker. Worker replies join the same quote thread. Corrections invalidate the previous approval before preparation resumes.

`model.turnTimeoutSeconds` controls each model call (default 45, range 1–180). Worker preparation retries failures at most three times, with 5- and 10-second backoffs, then waits for fresh user input. Configure `acknowledgement.delaySeconds` below the model budget if progress feedback is desired. A fresh clarification gets its own acknowledgement and retry budget. Logs record workflow/input IDs, attempt, stage, duration, provider, and safe HTTP/request identifiers without provider response bodies or conversation text.

## Creating a poll with consequences

Poll creation asks “What should happen when this poll finishes?” Choose no actions, configure actions, or use a preset program. Configuration accepts multiple actions, explicit result conditions, stable option mappings and dependencies. The requester must choose automatic application or confirmation after the result. Presets supply the program and always leave this policy choice to the requester.

Community Events declares editing and cancellation. Editing uses the same profile questions, span/end fields and location validation as `/event edit`, including its calendar, poll replacement, group and lifecycle work. Cancellation uses the event cancellation lifecycle and its cleanup receipts. Other plugins become available by declaring their own actions; Poll Assistant and the preset builder do not select plugins by name.

Community Events discovery supplies `currentGroupEvent` only when exactly one eligible, authorized event owns the invoking subgroup. It does not infer ownership from a title or the announcement group, and an explicit event selection takes precedence. Its returned `describeInputSchema` advertises a read-only `locationQuery`; `locationCandidates` contain geocoder-backed coordinates and validated timezones for preparation. Ambiguous events or places still require the requester to choose.

The final preview and publication announcement include the consequences. Once the poll is committed for publication, its program, option mappings, target guards and application policy are immutable. No language model interprets the result at execution time.

The finalized result and its action handoff are committed in one SQLite transaction. An unresolved tie produces no action handoff. The authoritative tie resolution creates it. Recovery creates the PostgreSQL workflow once, then applies either the saved automatic policy authorization or an approval from the original requester. Current provider permissions are checked again. A relevant intervening event edit blocks the affected action for review.

Use `/poll actions <poll ID>` to inspect action status separately from the voting result. The requester can use `review` to prepare a new approval for unfinished actions, `retry` for retryable failures, and `cancel` to stop remaining work. Dependencies wait for successful predecessors; independent actions continue after a failure. Completed actions retain their receipts during review and retry. Cancellation cannot undo an operation already in progress.

Poll Assistant's **Creation presets** panel edits the action graph with the host's workflow editor: a `workflow` field in a console view (Core API 0.3.49), with schema-based values, conditions, mappings and dependencies. Targets and dynamic fields are revalidated for the actual requester in chat before publication.

## Declaring an action

A plugin manifest's `workflowActions` entries specify a namespaced action ID and version, supported sources (`assistant`, `poll_outcome`), localized title/description keys, JSON input/output schemas, permissions/capabilities, and four declared service methods:

- `describe` lists eligible targets and dynamic input fields without mutation.
- `prepare` validates all possible mapped inputs and returns normalized input, a human-readable summary, affected resource fields, and a conflict guard.
- `execute` rechecks the current actor, target and guard, applies the provider's domain operation under the supplied stable operation ID, and returns completed, pending, blocked or failed.
- `inspect` reads the durable receipt for that operation; it must resolve uncertain delivery without repeating a completed operation.

The service's execute method is a mutation; the other three are reads. The provider owns domain validation and idempotency. Preparation cannot send messages, create live sessions or mutate domain records. Input bindings must refer to declared types. Overlapping effects require an explicit dependency unless conditions make the branches mutually exclusive. Action graphs accept up to 64 nodes and reject missing dependencies and cycles.

`assistant.actions.list`, `.describe` and `.prepare` expose these contracts. `.execute` is allowed only as an exact step of the confirmed task. The server supplies its prepared guard.

## Registering a command

Register the command once through `registerCommands`. The router discovers it by its registered syntax and uses any ordinary help metadata. Optional `metadata.input` supplies usage, a JSON schema, validation, and a read-only preview. The command inventory exposes the schema and uses the same usage string as typed help.

The proposal binds mutating commands to the requester, original chat, exact arguments, and resolved target. The router rechecks current permission and target resolution when the command runs. Existing command preparation and verification hooks still work with installed plugins. For commands that open a menu, the assistant can submit the exact values the requester approved. Additional choices require the requester’s input.

Confirmed workflows arrived with the additive PostgreSQL migration `20260912000100_confirmed_workflows`, Poll Assistant data version 5 and Community Events data version 18. No existing poll is assigned new consequences by migration. Existing specialized event start-time agreements retain their original owner and are not executed twice through this mechanism.
