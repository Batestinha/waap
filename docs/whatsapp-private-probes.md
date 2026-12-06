# WhatsApp Private Probes Compatibility Matrix

The live monitor checks no private WhatsApp Web operation. Bots stopped running WhatsApp Web on 12-06: every transport operation runs on whatsmeow or Baileys, and group-history eligibility (`group.historyBundle.check`) moved to Baileys' own rollout and group-mode check. The table still records the probes, which the console viewer can run and which `npm run probes:check` re-tests. Direct calls into WhatsApp Web internals belong under `src/platform/transport/privateProbes/`.
Community group link and unlink are not private probes: they are stable Baileys-owned operations and must not route through whatsmeow or WhatsApp Web.

WABP has used whatsapp-web.js 1.34.8 since 2026-11-26. The "Last confirmed" columns below record the last manual confirmation, which predates that update; the status checks re-test each probe against the running build.

Run read-only status checks with:

```bash
npm run probes:check
```

Run opt-in mutating canaries only against disposable WhatsApp test groups:

```bash
PROBES_ALLOW_MUTATION=1 PROBES_MUTATING_GROUP_ID=120000000000000000@g.us npm run probes:check:mutating
```

`PROBES_MUTATING_RESET_INVITE=1` additionally exercises invite-link reset and will invalidate the target group's current invite link.
`PROBES_MUTATING_HISTORY_PARTICIPANT_WIDS=user@c.us,...` exercises the native add-with-history action. WA-JS adds members or sends a recipient-specific invitation, and Baileys shares recent history with confirmed new members when the group qualifies.

| Probe id | Risk | Internal modules / globals | Last confirmed whatsapp-web.js | Last confirmed WhatsApp Web build | Test requirements | Verification / fallback | Known failure modes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `metadata.chatModel.read` | read-only | `WAWebCollections`, `WAWebWidFactory`, `WAWebFindChatAction`, `WWebJS.getChatModel` | 1.34.7 | 2.3000.1042609398 | Group/community visible to bot | Fallback after public `chat.groupMetadata`; no mutation | Chat not loaded, collection key changed, `getChatModel` unavailable |
| `metadata.groupCollection.read` | read-only | `WAWebCollections`, `WAWebWidFactory` | 1.34.7 | 2.3000.1042609398 | Group/community visible to bot | Fallback after public metadata and chat model | Group metadata collection renamed or update rejects |
| `community.linkedGroups.list` | read-only | `WAWap`, `WADeprecatedSendIq` | 1.34.7 | 2.3000.1042609398 | Community parent visible to bot | No public fallback; returns unsupported when IQ modules are unavailable | IQ namespace changes, response shape changes, bot lacks community access |
| `community.create` | mutation | `WAWebCommunityCreateJob`, `WAWebCommunityCreateUtils`, `WAWebCommunityCreateStore` | 1.34.7 | Unsupported on 2.3000.1042609398 | Disposable test account allowed to create communities | Normalizes returned community id; verification timestamp recorded on successful normalized result | Module/method renamed, create result lacks community id, account create limit |
| `group.invite.reset` | dangerous mutation | `WAWebWidFactory`, `WAWebGroupInviteJob` | 1.34.7 | 2.3000.1042609398 | Disposable group/community where invite reset is allowed | Fails closed unless public invite-code read-back confirms a new/current code | Invite read-back unavailable, module renamed, bot lacks admin rights |
| `group.historyBundle.check` | read-only | `WAWebWidFactory`, `WAWebGroupHistoryGating` | 1.34.7 | 2.3000.1042618720 | Group visible to bot | Read-only preflight used before adding participants with history; prevents membership mutation when the target group is not history-send enabled | Sender gate disabled for group, module renamed |
| `group.property.set` | mutation | `WWebJS.getChat`, `WAWebSetPropertyGroupAction` | 1.34.7 | 2.3000.1042609398 | Disposable group/community where bot is admin | Fails unless metadata read-back confirms expected field change | ServerStatusCodeError rejection, property key renamed, metadata lag, bot lacks admin rights |

When detection is `unsupported`, `degraded`, or `failed`, operator controls backed by that probe must be disabled. Dangerous mutations must fail closed if detection or verification is uncertain.
