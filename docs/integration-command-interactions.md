# Interaction policies for integration commands (proposal)

Status: agreed with Integration Manager's owner, 2026-11-30. Follows #149 (command
audiences). Integration Manager 1.6.0 ships it once the remote catalog declares aliases.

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

Declaring a WABP `interactionPolicy` on these commands today would silently change remote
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

The field sits on the alias, not the capability: WABP enforces policies per command
registration, and one capability can be exposed under several aliases.

The contract states what a declared alias means:
1. **The host owns the private handoff.** A group invocation gets WABP's notice before the
   first private delivery. `actor_private` routes in that invocation must use
   `fallback: "none"`. The catalog validator rejects other values on a declared alias.
2. **Question placement follows the kind.** `immediate` invocations must not ask anything;
   the validator rejects an interactive capability that returns a question for one.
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

- Map each alias's `interaction` to `interactionPolicy` in the metadata passed to
  `replaceNamespaceAliasesAtomically`. The host then creates one `CommandConversation`
  per invocation.
- When an invocation continues later (a prompt answer or a session continuation), keep
  `commandConversationId` in the stored session. Pass it to `promptChoice` for prompts
  created outside the command and prompt-lock handlers, so the notice and budget survive
  restarts.
- Declare `workspace status` as immediate. `/register` and `workspace *` stay
  undeclared until the remote declares the capabilities they dispatch to. A local
  declaration would duplicate the remote's routing and could disagree with it. Today their
  prompts are already private and requester-only.

## Rollout

1. Contract: add the optional field. It is additive, so the protocol stays v2.
2. Remote, in the Workspace platform repository (the owner of the workspace-connector v2
   contract there): declare `interaction` on aliases whose workflows already avoid group
   fallbacks. Start with registration and gallery upload, both guided with the requester.
3. Integration Manager 1.6.0: map the field. Requires core API ^0.3.39.
4. Live check: a group alias invocation gets the host's notice, then asks privately, with
   no fallback.
