# WAAP domain model

WAAP hosts bots. A personal notebook, a scheduled integration and a community
organiser are equally valid applications. Group membership is optional. This
document defines the target contract. See [migration status](domain-audit.md)
before relying on a capability in a particular release.

## Ownership and lifetime

| Concept | Authority | Changing or retiring it |
| --- | --- | --- |
| Bot | Stable bot ID, name, optional picture, duties and crew membership | Renaming or disconnecting keeps the same bot. Retire explicitly and reconcile outstanding work first. |
| WhatsApp account | Sender address, authentication, sessions, delivery budget, trust and observed membership | At most one active account per bot and one bot per account. Keep sender history on replacement. Never copy credentials, membership or contact trust. |
| Bot Profile | Reusable configuration including enabled plugins, language and replies | Editing affects every use. Copy before customising. Removing an assignment preserves data and voice. |
| Person | Stable human identity and verified communication addresses | Recheck access when addresses, grants or memberships change. |
| Conversation | Where an interaction happens, including PM, self-chat and group chat | Moving to another chat preserves the original workflow's authority and unit. |
| Management unit | Boundary for access and operational data, including bot-wide, personal, group and community work | Reassigning work preserves the unit. Treat erasure as a separate explicit operation. |
| Plugin | Business rules, resource types, commands and storage within authorised boundaries | Disabling stops execution and retains data. Removal follows the plugin's retention contract. |
| Voice | AI Assistant's personality for exactly one bot and one unit | Disable to suspend. Reset only that pair. A profile change or account replacement keeps it. |
| Crew | Coordination and distribution of duties across bots | Changing members changes eligibility for work. Each member keeps its own voice. |

A bot's name and picture are its presentation. The WhatsApp sender identity
(`WaIdentity`) is a transport fact. A runtime binding runs a sender. Neither a
binding nor an address is a durable bot ID. A bot can run without a sender.

## Resolving work

1. Authenticate the initiating actor or scheduled job. Discard history and
   outbound echoes as sources of work. Self-chat requires verified operator
   input and gives no administrative grant.
2. Resolve a continuation before choosing a new context. Match the prompt,
   actor, original bot, plugin and unit. Disambiguate multiple valid choices.
   Recheck access, plugin activation and expiry at dispatch and before effects.
3. For new work, resolve an eligible assignment. Private access is by explicit
   assignment, authorised membership or an operator-enabled public PM profile.
   An explicit opt-out wins. Self-chat uses the bot unit. A personal PM has its
   own unit. Work without a chat uses a bot-wide assignment.
4. Load behaviour by profile. Use the unit for data and access. An operator
   choosing a profile does not thereby grant every plugin access to every chat.
5. The plugin decides what to do. The host enforces generic capabilities,
   permissions and delivery policy. The assistant retrieves its voice by the
   persistent bot and unit. Permission to learn is an independent decision.

For example, Mag asks a participant a private question about an event in
Topo & Maré. The continuation uses that community's unit and Mag's voice there.
The registration plugin decides which fields to publish. Giz in that same
community and Mag in a different community both learn independently. An
unrelated personal note in the same PM stays outside the registration.

## Compatibility

Legacy `Scope` storage represents a Bot Profile. Existing plugin `scopeId`
normally names a unit. Historical equal IDs are an accident of migration.
Never infer one from the other. Keep installed contracts working until their
successors pass upgrade, access, recovery and replay checks.
