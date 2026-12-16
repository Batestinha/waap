# Interaction policies for integration commands (proposal)

Status: agreed with Integration Manager's owner, 2026-11-30. Follows #149 (command
audiences). Rollout steps 1 and 2 are done: `@waap/workspace-connector-contracts` 0.8.0 is
in this repository, and Integration Manager 1.6.0 shipped (1.6.2 is installed as of 12-02).
Step 3, the remote catalog declaring `interaction` on its aliases, belongs to the Workspace
platform repository (see Rollout).

## Problem

Integration Manager registers its commands from a remote workspace catalog:
- `workspace *` and `/register`;
- dynamic aliases from `WorkspaceConnectorCommandAliasV2`.

The remote workflow routes every action itself:
- `origin`;
- `current`;
- `scope_chat`;
- `actor_private` with `fallback: origin | current | none`.

Its prompts already go to the requester's private chat, with only the requester voting.

Declaring a WAAP `interactionPolicy` on these commands today would silently change remote
behaviour:
- Inside a declared conversation, the host strips every private-to-group fallback, which
  overrides an `actor_private` route whose `fallback` the remote chose.
- The host decides where questions go (the brief budget, or private for personal guided
  workflows). The remote doesn't know this happens.

So the policy must come from the party that owns the workflow: the remote capability.

## Contract change

Add an optional `interaction` to the protocol v2 command alias:

```ts
WorkspaceConnectorCommandAliasV2Schema = z.object({
  namespace, capabilityId, contexts, descriptionByLocale, usageByLocale,
  interaction: z.object({
    kind: z.enum(['immediate', 'brief', 'guided']),
    conversationAudience: z.enum(['requester', 'invoking_chat', 'target_group']),
    resultAudience: z.enum(['requester', 'invoking_chat', 'target_group'])
  }).strict().optional()
}).strict();
```

The field sits on the alias, not the capability: WAAP enforces policies per command
registration, and one capability can be exposed under several aliases.

The contract states what a declared alias means:
1. **The host owns the private handoff.** A group invocation gets WAAP's notice before the
   first private delivery. `actor_private` routes in that invocation must use
   `fallback: "none"`. The connector rejects a declared alias's response that routes
   `actor_private` with another fallback (`workspaceConnectorInteractionIssues`).
2. **Question placement follows the kind.** `immediate` invocations must not ask anything:
   the connector rejects a `choice`, a `request_media` or a session in their responses.
   `brief` keeps two questions in the invoking chat. `guided` with `requester` asks
   privately from the first question.
3. **`origin` and `scope_chat` routes are unchanged.** Publications to groups stay where
   the remote sends them. `current` means the conversation's current chat, so it is
   private once the conversation has moved.
4. **Undeclared aliases keep today's behaviour exactly.**
5. **Granted reach stays private.** A member acting through granted reach
   (`privateManagedTarget.acceptsGrantedReach`) has left every group of the scope. A
   declared invocation for them must never route a private exchange to an `origin` or
   `scope_chat` group. `fallback: "none"` keeps it private. Reach only decides what the
   member may target, in the command guard; the declared policy decides where the
   exchange goes after that.

## Integration Manager 1.6.0

- `/register` registers with the `interactionPolicy` that its alias declares in the last
  synced catalog. The host then creates one `CommandConversation` per invocation.
  Integration Manager no longer registers catalog aliases dynamically, and the core refuses
  a duplicate registration, so a changed declaration takes effect at the plugin's next
  start.
- The connector holds an invocation to these rules (`workspaceConnectorInteractionIssues`)
  only when both the host conversation and the alias declare the interaction.
- When an invocation continues later (a prompt answer or a session continuation), keep
  `commandConversationId` in the stored session. Pass it to `promptChoice` for prompts
  created outside the command and prompt-lock handlers, so the notice and budget survive
  restarts.
- Declare `workspace status` as immediate. `workspace *` stays undeclared, and app plugins
  declare their own native commands (`/gallery`). A local declaration would duplicate the
  remote's routing and could disagree with it.

## Rollout

The field is additive on the wire, so the protocol stays v2. But aliases parse strictly, and the
Workspace authorizes each invocation against its current catalog revision and digest. A
connector that predates the field rejects a catalog that declares it and keeps the old digest,
so the Workspace refuses every alias invocation it makes. Connectors therefore go first:

1. Contract: `@waap/workspace-connector-contracts` 0.8.0 adds the optional field and
   `workspaceConnectorInteractionIssues`.
2. Integration Manager 1.6.0: accept and map the field. Requires core API ^0.3.39. Install it
   on every account that runs Integration Manager.
3. Remote, in the Workspace platform repository (the owner of the workspace-connector v2
   contract there): accept the field in its contract copy, then declare `interaction` on
   aliases whose workflows already avoid group fallbacks, with a catalog revision bump. Start
   with registration and gallery upload, both guided with the requester. Deploy it only after
   step 2.
4. Live check: a group alias invocation gets the host's notice, then asks privately, with
   no fallback.
