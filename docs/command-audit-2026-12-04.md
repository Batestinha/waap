# WABP command ownership audit

The audit compares account-runtime registration with the operator-console command inventory, console action descriptors, router fallback, reserved flow controls, help and workspace alias contracts. The plugin inventory uses the 16 installed production manifests on Strongsidecar on December 4, 2026, the matching command registrations, and the WABS catalog at `9aea645`. Command examples, help search terms and HTTP routes were checked for references to retiring names.

## Retirements

| Command | Current owner and disposition |
| --- | --- |
| `/gm list`, `/gm discover` | Group inventory and discovery are operator-console operations. |
| `/gm new-scope`, `/gm attach`, `/gm detach` | The operator console manages Shared Settings and the conversations they cover. |
| `/gm community-policy`, `/gm community-inherit` | Community Governor owns the inheritance decision. Its console controls invoke the current policy provider. |
| `/gm add-group`, `/gm mode` | Removed by the governance decoupling. The first cleanup clears residual help, locale and handbook entries. |
| `/scope list`, `/scope dump`, `/scope tree`, `/scope delete` | The Shared Settings console and its operator action API cover inventory, hierarchy, diagnostics and confirmed deletion. The entire chat namespace is retired. |
| `/pm grant`, `/pm revoke` | Admin Assistant owns the Mod delegation controls. The host still stores and checks plugin-declared grants. |
| `/pm allow`, `/pm deny`, `/pm clear-override` | Permission overrides are managed through the operator console. Host authorization still evaluates existing overrides. |
| `/plugin test` | The old check validated the manifest and parsed an empty config. Current package validation runs during installation and load, and `/plugin verify` verifies an installed package. The old console test action is retired too. |
| `/chatarchive delivery` | Archive Courier publishes **Automatic group history** through `/subscriptions`. Retire the separate command, its archive menu entry, and its host-side preference adapter. Stale archive arguments return standard usage and an outstanding old preference confirmation cannot write. |

The old `/archive`, `/history` and `/claim` namespaces are already absent. Owner onboarding uses `/om new-owner`. The removals add no aliases. `/bot/scopes` is the console route for Shared Settings.

## Current core commands

| Family | Commands and owner |
| --- | --- |
| Help | `/help` renders commands and operations visible to the caller. Help keywords and help paths select documentation. |
| Identity | `/whoami` and `/am me`, `inspect`, `sources`, `explain`, `list`, `refresh`, `refresh-contacts` cover identity inspection or refresh of host observations. Address Book Sync writes contacts to WhatsApp. |
| Owner | `/om new-owner`, `accept`, `refuse`, `block`, `unblock`, `list`, `revoke` administer the bot owner onboarding flow. |
| Subowners | `/so list`, `revoke`, `audit` administer bot subownership. These are installation access records. |
| Groups | `/gm status`, `health`, `leave`, `restore`, `ignore`, `unignore`, `ignored` inspect live or cached state and maintain the host group registry. `/gm leave` marks the local record as left. Admin Assistant owns WhatsApp group leave. |
| RBAC diagnostics | `/pm roles`, `assignments`, `overrides`, `effective`, `matrix`, `who-can`, `why`, `simulate` inspect host permission enforcement. |
| Audits | `/audit recent`, `search`, `show` inspect bounded audit records. |
| Outbox | `/ops outbox`, `outbox-show`, `outbox-retry` inspect and repair host delivery. |
| Plugin lifecycle | `/plugin list`, `wabs`, `install`, `install-source`, `update`, `remove`, `removal-abandon`, `enable`, `disable`, `config`, `config-unset`, `config-reset`, `status`, `verify`, `trust`, `reload`, `explain` manage host package installation, configuration and activation. |
| Locale | `/language list`, `install`, `validate`, `enable`, `disable`, `uninstall`, `set`, `reload`, `status` operate the host language-pack service. |
| Archive | `/chatarchive`, including `--get` and `--search`, reads, searches, exports or links to retained chats. The access provider controls read access. The privileged send option delegates to the Courier action. |
| Subscriptions | `/subscriptions` lists and updates member offers declared by enabled providers. It accepts a declared offer and choice or a page selector. |
| Flow controls | `/back`, `/cancel`, `/stop`, `/skip`, and `/keep` are reserved flow inputs. Their use depends on the active flow step. |

## Current plugin commands

| Plugin | Commands and owner |
| --- | --- |
| Admin Assistant | `/admin status`, `suspend`, `expel`, `lift`, `extend`, `cases`, `warn`, `pardon`, `warnings`, `lock`, `unlock`, `test`, `resolve`, `delete`, `pin`, `unpin`, `send`, `send-media`, `send-document`, `approve`, `reject`, `add`, `add-history`, `send-history`, `remove`, `promote`, `demote`, `title`, `description`, `picture`, `picture-clear`, `info-lock`, `info-unlock`, `member-add`, `join-approval`, `disappearing`, `report-to-admin`, `history-share`, `invite-link`, `revoke-invite`, `unlink-community`, `leave`, `create-group`, `delete-chat`, `create-community`, `subgroup`, `community-group-create`, `community-member-add`, `dismantle-group`, `dismantle-community`, plus `/group create`, `/report` and `/rules`. These perform or inspect moderation, native WhatsApp actions and subgroup workflows. |
| AI Assistant | `/assistant status`, `on`, `off`, `config`, `personality`, `quota` manage the bundled assistant. |
| Bot News | `/updates` returns the community updates group link. |
| Event Manager | `/event`, `new`, `edit`, `list`, `poll`, `status`, `translate`, `cancel` serve event workflows. |
| Integration Manager | `/workspace`, `/workspace status`, `/register`. Capability routing checks the workspace catalog against commands claimed by installed providers. Current alias declarations name `/register` and `/gallery`, with Gallery retaining its own command router entry. |
| Onboarding | `/onboarding preview`, `status`, `resend`, `catch-up` inspect and operate welcome workflows. |
| Piwigo Gallery | `/gallery` owns gallery uploads. |
| Poll Assistant | `/poll`, `create`, `list`, `status`, `open`, `close`, `cancel`, `resolve`, `actions` own poll workflows. |
| Sticker Thief | `/stickers subscribe`, `unsubscribe`, `status`, `send`, `random`, `resend`, `forget` are supported plugin entry points. The plugin also offers its digest in `/subscriptions`. |
| Weather | `/weather` owns forecast requests. |
| No slash registrations | Address Book Sync, Archive Courier, Calendar, Chat Archive, Community Governor, Geocoder, and Sticky Member Tags serve console actions, typed service calls, background work or member offers. |

WABS marks nine predecessor packages as superseded and blocks new installs of those entries. Their immutable manifests remain available as release history. The predecessor-only `/mod status`, `suspend`, `expel`, `lift`, `extend`, `cases`, `warn`, `pardon`, `warnings`, `lock`, `unlock`, `test`, and `resolve`, along with `/subgroup create`, `/title`, `/description`, `/pin` and `/unpin`, have no active production provider. Admin Assistant supplies the supported equivalents. Registration and dispatch tests also check these predecessor-only names against the current WABP router.
