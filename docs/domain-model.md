# WAAP domain model

WAAP hosts bots. A personal notebook, a scheduled integration and a community
organiser are equally valid applications. Group membership is optional. This
document defines the target contract. See [migration status](domain-audit.md)
before relying on a capability in a particular release.

## Ownership and lifetime

| Concept | Authority | Changing or retiring it |
| --- | --- | --- |
| Bot | Stable bot ID, name, optional picture, duties and crew membership | Renaming or disconnecting keeps the same bot. Retire explicitly and reconcile outstanding work first. |
| WhatsApp account | Sender address, authentication, sessions, delivery budget, trust and observed membership | Exactly one assigned account per bot. A spare account can remain unassigned. Keep sender history on replacement. Never copy credentials, membership or contact trust. |
| Bot Profile | Reusable configuration including enabled plugins, language and replies | Editing affects every use. Copy before customising. Removing an assignment preserves data and voice. |
| Person | Stable human identity and verified communication addresses | Recheck access when addresses, grants or memberships change. |
| Conversation | Where an interaction happens, including PM, self-chat and group chat | Moving to another chat preserves the original workflow's authority and unit. |
| Management unit | Boundary for access and operational data, including bot-wide, personal, group and community work | Reassigning work preserves the unit. Treat erasure as a separate explicit operation. |
| Plugin | Business rules, resource types, commands and storage within authorised boundaries | Disabling stops execution and retains data. Removal follows the plugin's retention contract. |
| Voice | AI Assistant's personality for exactly one bot and one unit | Disable to suspend. Reset only that pair. A profile change or account replacement keeps it. |
| Crew | Coordination and distribution of duties across bots | Changing members changes eligibility for work. Each member keeps its own voice. |

A bot's name and picture are its presentation. The WhatsApp sender identity
(`WaIdentity`) is a transport fact. A runtime binding runs a sender. Neither a
binding nor an address is a durable bot ID. Creating a bot requires a stopped, linked account with a verified WhatsApp identity.
A disconnected sender remains assigned. Replacing it retires the previous
account and keeps its history. Restoring a retired account makes it a spare.
Only an operator can assign it to another bot.

The bot's WAAP name and configured picture are applied to its linked
WhatsApp account after the runtime verifies the connection. When
creating a bot, WAAP can adopt the account's cached WhatsApp picture.
A replacement receives the bot's current presentation. Removing a
picture in WAAP clears it in WhatsApp. If WhatsApp declines an update,
the roster shows the failure and offers a retry.

## Profiles in the console

Open **Bots → Roster** to select a bot or a crew. **Profiles** holds shared
configuration. Check **Used by** before editing or duplicate for independent
settings. Bots can work entirely through private messages, Message yourself,
or background tasks.

A crew can assign profiles to chats, people, bot-wide tasks, self-chat and
public PMs. In Chats, use **Change in Roster** to open the same conversation editor. Review
which members will inherit before applying a change. Existing choices stay
individual until the operator explicitly switches to following the crew.
Explicit opt-outs always win. Otherwise a direct choice takes precedence over
the crew rule, followed by community inheritance. An ordinary self-chat
message is shared only with plugins explicitly selected for this purpose.

Crew rules are projected transactionally into the existing chat, private
and bot routes. A member leaving a crew loses only inherited routes.
The first assignment in a discovered group enables eligible members that
already belong to it. Ignored and departed groups stay excluded. Eligibility
does not transfer authority to perform an operation or deliver it twice.

Account restrictions, local pacing and connection health are separate.
A confirmed companion restriction pauses automation without changing
assignments. A refusal with code 463 alone holds first contact. The account
page shows evidence and timing. A timer does not re-link a device.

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
