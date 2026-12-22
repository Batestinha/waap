# Official plugins

WAAP's core manages accounts, groups, communities, scopes, permissions,
conversations, jobs and the console. Every official plugin has its own repository.
Install plugins from [WAAPS](https://github.com/Batestinha/waaps) in the console.
Choose **Bots → Bot Profiles → Plugins** to enable and configure a plugin.

AI Assistant uses its existing identity `official.nl-assistant`. For an upgrade
from a bundled version, include the verified archive in the coordinated plugin
adoption plan. Keep the existing installation row, profile settings, overrides,
language catalogs and history. On rollback restore its previous installation
reference and matching core image. Fresh installations have no assistant until
an operator installs and enables the package.

Opening WAAPS downloads only metadata. Installing or updating a plugin
downloads its immutable release archive and checks its SHA-256 checksum first.
WAAPS lists the versions and the core API range each release needs; see
[WAAPS](wabs.md).

## The plugins

| Plugin | ID | What it does |
| --- | --- | --- |
| [Address Book Sync](https://github.com/Batestinha/waap-plugin-address-book-sync) | `official.address-book-sync` | Saves group members to the bot's WhatsApp contacts once it learns their names; retries pending contacts and repairs labels it saved before. |
| [AI Assistant](https://github.com/Batestinha/waap-plugin-nl-assistant) | `official.nl-assistant` | Answers questions and confirms actions in groups and private chats. |
| [Archive Courier](https://github.com/Batestinha/waap-plugin-archive-courier) | `official.archive-courier` | Privately sends readable group archives: automatically to newcomers, or on request to an eligible recipient. |
| [Bot News](https://github.com/Batestinha/waap-plugin-bot-news) | `official.bot-news` | News about the bot (new features, commands, rule changes), posted once in a community's updates group, which members join with `/updates`. |
| [Calendar](https://github.com/Batestinha/waap-plugin-calendar) | `official.calendar` | Publishes a community's event schedule to the calendar feed of the workspace connected to the bot account. |
| [Chat Archive](https://github.com/Batestinha/waap-plugin-chat-archive) | `official.chat-archive` | Decides who may read which retained chats on the archive website, and what `/chatarchive` offers. |
| [Community Governor](https://github.com/Batestinha/waap-plugin-community-governor) | `official.community-governor` | Makes a WhatsApp community work like one server: one policy for who is an admin, how people get in and who creates groups, carried out by Admin Assistant. Owns community inheritance. |
| [Event Manager](https://github.com/Batestinha/waap-plugin-unit-events) | `official.unit-events` | Creates and edits events, schedules announcements and manages event groups (`/event`). |
| [Geocoder](https://github.com/Batestinha/waap-plugin-geocoder) | `official.geocoder` | Service-only: turns place names into coordinates, time zones and map links for other plugins. |
| [Admin Assistant](https://github.com/Batestinha/waap-plugin-admin-assistant) | `official.admin-assistant` | Membership, join requests, group settings, subgroups, rules and moderation: reports, warnings, suspensions, expulsions, and protection against spam and raids (`/admin`). |
| [Integration Manager](https://github.com/Batestinha/waap-plugin-integration-manager) | `official.integration-manager` | Connects a bot account to an external workspace, such as a community's website: account registration and linking (`/register`), and requests, replies and notices for the enabled integrations (`/workspace`). |
| [Onboarding](https://github.com/Batestinha/waap-plugin-onboarding) | `official.onboarding` | Private welcomes with the group rules, a welcome gate and its welcome group, and the late welcome (`/onboarding`). |
| [Piwigo Gallery](https://github.com/Batestinha/waap-plugin-piwigo-gallery) | `official.piwigo-gallery` | Members upload photos and videos to Piwigo albums with `/gallery`. |
| [Poll Assistant](https://github.com/Batestinha/waap-plugin-poll-assistant) | `official.poll-assistant` | Polls for decisions, surveys and quantity totals, in the group or privately, with configured follow-up actions (`/poll`). |
| [Sticker Thief](https://github.com/Batestinha/waap-plugin-sticker-thief) | `official.sticker-thief` | Collects stickers shared in enabled groups or found in their archives; members request them or subscribe to digests (`/stickers`). |
| [Sticky Member Tags](https://github.com/Batestinha/waap-plugin-sticky-member-tags) | `official.sticky-member-tags` | Keeps the bot's own WhatsApp member tag the same across selected groups. |
| [Weather](https://github.com/Batestinha/waap-plugin-weather) | `official.weather` | Current weather and forecasts with `/weather`, including marine conditions and tides for coastal places. |

Each plugin's repository is named `wabp-plugin-` plus the plugin ID without
`official.`. GitHub redirects the former repository names; never create a new
repository under one, or the redirect stops. Services published under a
former ID (`official.community-events.*.vN` and so on) keep it, except the
member-subscription services, which must start with the plugin ID.

### Superseded plugins

WAAPS still lists these so existing installations can migrate. Each entry names
its successor in `supersededBy`; don't install them in new setups.

| Plugin | ID | Replaced by |
| --- | --- | --- |
| Moderation | `official.moderation` | Admin Assistant |
| Community Subgroups | `official.community-subgroups` | Admin Assistant |
| Workspace Connector | `official.workspace-connector` | Integration Manager, together with Calendar, Piwigo and Chat Archive |
| Group Administration Assistant | `official.community-admin` | Admin Assistant |
| Community Events | `official.community-events` | Event Manager |
| Sticky Member Tags (former ID) | `official.community-permanent-member-tag` | Sticky Member Tags |
| Archive Courier (former ID) | `official.send-group-history` | Archive Courier |
| Calendar (former ID) | `official.workspace-calendar` | Calendar |

## How they work together

Plugins never call each other's code. A plugin offers **services**: versioned
methods declared in its manifest (`services`). Another plugin calls them through
`context.services.call(...)`, and only when both are enabled in the scope. A
plugin also declares the peers it can work with (`integrations`), and the
console shows them under **Supports**. Every plugin must keep working when a
peer is missing, disabled or older. A hard requirement is declared separately
in `dependencies`: Weather needs Geocoder, Calendar needs Integration
Manager 1.3 or later, and Community Governor needs Admin Assistant 1.10.1 or
later.

### Governed communities

A community is governed when Community Governor is set to *Keep* there and
its policy has been applied once. Some features work only then:

- Onboarding's welcome gate and welcome group;
- Bot News's updates group;
- an event's own group in Event Manager;
- `/group create` in Admin Assistant.

Elsewhere these plugins work in their other mode: welcomes without the gate,
editions in the announcement group, events without their own group. Poll
Assistant and Archive Courier are never restricted: they only recommend
private ballots, or say whether a group's archive can be complete. When
Community Governor can't be asked, what runs goes on and nothing new starts.

| Service | Offered by | Used by |
| --- | --- | --- |
| `official.geocoder.v1` | Geocoder | Event Manager (event places and time zones), Weather (named places) |
| `official.weather.v2` | Weather | Event Manager (forecasts and tides in event messages) |
| `official.community-admin.standings.v1` | Admin Assistant | Chat Archive, Integration Manager, Onboarding and Bot News, each deciding what an active suspension or expulsion means for it |
| `official.community-admin.rules.v1` | Admin Assistant | Onboarding (the published group rules in welcomes), Bot News (what changed in the rules, for the next edition) |
| `official.community-subgroups.v1` | Admin Assistant | Event Manager (each event's own subgroup), Onboarding (its welcome group), Bot News (its updates group) |
| `official.admin-assistant.group-policy.v1` | Admin Assistant | Community Governor only (the policy to carry out, and how each group is) |
| `official.community-governor.status.v1` | Community Governor | Onboarding, Bot News, Event Manager, Poll Assistant and Archive Courier (whether the community is governed) |
| `official.onboarding.join-gate.v1` | Onboarding | Admin Assistant (whether the gate decides about a request), Community Governor (whether a gate is wanted, and its welcome group) |
| `official.onboarding.managed-groups.v1` | Onboarding | Archive Courier (no archive of the welcome group for newcomers, unless set), Bot News (the welcome group is never offered as the updates group) |
| `official.onboarding.news-handover.v1` | Onboarding | Bot News (takes each scope's updates group, editions and draft over from Onboarding & Updates, once) |
| `official.bot-news.updates-group.v1` | Bot News | Onboarding (the late welcome's link, the welcome gate's join approval, the welcome group's choices), Archive Courier (the updates group's history) |
| `official.chat-archive.access.v1` | Chat Archive | The host: the archive website asks it who may read what |
| `official.poll-assistant.*` | Poll Assistant | Event Manager (attendance and scheduling polls) |
| `official.community-events.*` (former ID) | Event Manager | Piwigo (an event's date and place for an album), Admin Assistant (event-owned subgroups) |
| `official.integration-manager.*` | Integration Manager | Piwigo, Calendar, Event Manager and Archive Courier (Workspace capabilities, verified links and projections) |
| `official.workspace-calendar.*` (former ID) | Calendar | Event Manager (published event schedules) |

Members manage their own opt-ins with `/subscriptions`. Archive Courier
(`history`), Sticker Thief (`digest`) and Calendar (`calendar`) offer them,
through each plugin's `*.subscriptions.v1` service.

## What the host owns

Plugins use the host only through the versioned `@waaps/plugin-sdk`
(`packages/plugin-sdk`), and each package declares the core API range it needs
(`coreApiRange` in `wa-plugin.json`). The host owns:

- the WhatsApp transport;
- authorization;
- durable jobs;
- scope clocks;
- the operator console's renderers.

Plugins contribute declared commands, hooks, services, controls, console panels
and bounded console operations, and request side effects as controlled actions.
See [Plugin runtime](plugin-runtime-v0.2.md) and
[the console's plugin vocabulary](operator-console-control-catalog.md#plugin-console-vocabulary).

Scope clocks resolve the selected scope's time zone, then its nearest
configured ancestor, then UTC. Event Manager infers an event's IANA time zone
from the coordinates chosen with Geocoder. An event group's operations use that
time zone; existing UTC deadlines and stored event time zones stay as they were.

## Migration and tests

Installations from before WAAPS adopted the published packages in place. Plugin
IDs, scope settings, enablement, plugin databases and queued work were kept.
The previous plugin reference, describing the earlier in-image model and the
retired plugins, is kept with the maintainers' release records.

### Running the tests

After `npm ci` and `npm run prisma:generate`, run `npm run typecheck` to check
WAAP and the console. It prepares the source fixtures automatically. Run
`npm test` for the suite, or `npm run test:fixtures` before invoking Vitest
directly. The first preparation needs Git read access to WAAP and the six
repositories in `tests/fixtures/official-plugins.lock.json`. Git uses SSH
for an SSH checkout and HTTPS otherwise. The five release downloads require
an authenticated GitHub CLI with read access to those releases. Their
original SHA-256 values come from the pinned WAAPS registry. Integration
Manager contributes source only to the neutrality check.

No existing fixture directory is required. For disconnected work, set
`WAAP_TEST_FIXTURE_CACHE` to a trusted, previously prepared
`.cache/official-plugin-tests` directory with the six Git checkouts,
`index.json` and `archives/`. Use a full WAAP clone with the historical
assistant tree, prime npm's cache, then run
`npm_config_offline=true npm run test:fixtures`. Preparation verifies Git
revisions, trees, lockfiles, registry and archive hashes. Generated files
stay under the ignored `.cache` directory.

### Where regression tests live

WAAP exercises profile permissions, localized edits, workflow navigation,
runtime routing, audit and archive authorization with small test providers.
The adoption tests still use historical IDs, including `official.event-manager`,
to exercise real database moves and recovery with minimal package manifests.
Registry history is immutable. It can name retired plugins without fetching them.

| Former plugin | Tests for supported behavior |
| --- | --- |
| Community Events | [Event Manager](https://github.com/Batestinha/waap-plugin-unit-events/tree/main/tests) covers commands, versioned profiles, edits, cancellation and recovery. [Calendar](https://github.com/Batestinha/waap-plugin-calendar/tree/main/tests) covers feed ownership and retries. |
| Community Subgroups | [Admin Assistant](https://github.com/Batestinha/waap-plugin-admin-assistant/tree/main/tests) covers subgroup policy and suggestions. WAAP tests the host's provisioning and recovery operations. |
| Workspace Connector | [Integration Manager](https://github.com/Batestinha/waap-plugin-integration-manager/tree/main/tests) covers membership, delivery, media, grants and session recovery. |
| Send Group History | [Archive Courier](https://github.com/Batestinha/waap-plugin-archive-courier/tree/main/tests) covers eligibility, format failures and private delivery. |
| Community Permanent Member Tag | [Sticky Member Tags](https://github.com/Batestinha/waap-plugin-sticky-member-tags/tree/main/tests) covers startup, inherited settings and exemptions. |

Run `npm ci` and `npm test` in the relevant successor checkout. Archived
implementations of poll replacement, template rewrites and the former
calendar subscription UI are outside the current feature suite.

### Release evidence for Bot News

Bot News drafts from the deployed core and the plugin versions enabled in the selected scope. Each source is read as a journal of first-parent commits, each with its description (squash merges say there what changed for people). Bot News reads a journal window by window, about 2,550 characters each, from the last edition's checkpoint until it comes back empty.

The runtime looks for a component's journal in this order:

1. The release operator's snapshot for the exact version, `docs/edition-sources/<component>.json` in the image (`waap.json` for the core, matched by revision).
2. The `edition-releases.json` an official plugin archive carries beside its manifest.
3. The installed archive's public release tag.

So private editions can supply release context without giving the runtime a repository credential.

A journal lists the last 120 days before its revision and says how far back it reaches: `coversSince` (null when it lists the whole history). When the last edition is older than that, the reading is marked `partial`, and the composer says the source was only partly reviewed. A journal without `coversSince` (written before 12-08) counts as partial when it has 36 entries or more and its oldest is newer than the checkpoint.

Write a snapshot from the commit the archive was qualified from:

```
python3 scripts/edition-release-journal.py --checkout <repo> --revision <commit> --component <pluginId> --version <version> --repository <owner/repo> --release-notes --output docs/edition-sources/<pluginId>.json
```

`--days` and `--max-entries` change the span; a full (not shallow) clone is needed for the span to reach back. The repository credential stays with the release operator. Official plugins write the same file when packaging (`scripts/edition_journal.py`). The composer lists sources it could not read, or read only in part, and carries their checkpoints into the next suggestion.

## Qualifying the assistant cutover

After `npm run test:fixtures`, run
`node_modules/.bin/tsx scripts/qualify-conversation-package.ts <WAAPS index.json> <archive.tgz>`.
This checks the digest and package contracts, loads the immutable artifact with
the normal installation policy and simulates adoption and rollback with both
enabled and disabled profiles. It uses no live account.
