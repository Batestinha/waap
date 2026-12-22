# Crew assistance

A crew covers a duty when an eligible member can perform it. A member can lack access to a chat without creating an incident. The roster shows unresolved duties once per crew. Management Units shows the same duties for the responsible unit. The Coverage tab shows individual checks, assistance decisions and recent history.

## Access policy

In **Bots → Management Units**, select a crew-managed group or community and open **Settings → Crew assistance**.

- **Approval required** is the default. WAAP checks existing access and offers an add or promotion for approval. Approving an add does not approve a subsequent promotion.
- **Automatic membership** allows adding a crew bot to a current group, including a confirmed voluntary return.
- **Automatic membership and administration** also permits promotion when the assignment requires it.

New access remains in place. A handover resets the policy. A change to the unit revision invalidates pending decisions. Approval applies to a single operation, chat, source account, target account and duty. A full operator can decline the offer. Optional changes leave the existing route available. Required changes and missed deadlines appear in the notification center.

The crew cannot override exclusions, an unknown departure, a removal, disabled profiles, account restrictions or a suspended unit. Restore access explicitly after review. A verified dismantling is terminal even when some accounts also recorded departures. If there are former enrollments and nobody is still enrolled, the chat stays in Former. A legacy LEFT enrollment by itself gives no evidence that the departure was voluntary. Never infer dismantling from age, absence, an event name or an old capability snapshot.

## Work and recovery

The runtime compares completion forecasts for eligible accounts with the paced cost of preparation. It checks pending scheduled jobs up to five minutes before dispatch. A blocked duty can request help immediately. Unknown timing alone does not justify an optional grant. Membership checks, adds, promotions and replies all use the existing transport governor. A pending invitation is not membership. If a change has an ambiguous result, the runtime inspects the group again without issuing a second change. The assisting account verifies its own capabilities and the current unit before acting.

WAAP retains the existing shared execution claim and recovery journal. Only pending, recoverable operations are eligible. A reply tied to a conversation owner, a running workflow, a command conversation and an operation with uncertain execution remain protected by their existing ownership rules. Portable private deliveries retain recipient-wide limits. Moving an interactive private prompt requires an eligible recipient relationship and acceptance. Account services continue to use their configured standby relay and drain controls.

### Scheduled plugin jobs

The optional `assistance` field on `PluginJobInput` in the SDK jobs module applies to a group-scoped job with an explicit unit. Supply `calls` as a positive estimated workload of up to 10,000 calls and `deadline` as an ISO timestamp with time zone. Leave the field out to preserve sender ownership. Set `transferable: true` only for an independent idempotent step that can run with another serving bot's identity, plugin instance and data access. The host checks the original queued job, unit, profile and plugin before recovery. Never include a credential, private thread or sender-specific handle in a transferable payload.

## Release and rollback

Apply the additive Prisma migration with the signed core release. Update console, account runtimes and workers together before allowing new queue jobs. Keep automatic policies disabled during initial verification. Set `WAAP_CREW_OBSERVE_ONLY=1` on all account runtimes for a dry run of access preparation. Review decisions under Coverage and the audit actions `crew.assistance.changed` and `crew.access.requested`. Clear observation mode after verification. There is no bulk enrollment or historical rewrite.

For rollback, disable automatic changes and resolve outstanding invitations. Drain pending crew preparation jobs before using binaries without that job type. Preserve the journal and access-attempt records for reconciliation. Rolling back software does not reverse a WhatsApp membership or promotion.
