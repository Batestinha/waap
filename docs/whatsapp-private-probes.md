# WhatsApp Private Probes Compatibility Matrix

Private probes are the managed compatibility layer for WhatsApp Web internals. All raw `pupPage.evaluate(...)` usage in transport code must live under `src/platform/transport/privateProbes/`.

Run read-only status checks with:

```bash
npm run probes:check
```

Run opt-in mutating canaries only against disposable WhatsApp test groups:

```bash
PROBES_ALLOW_MUTATION=1 PROBES_MUTATING_GROUP_ID=120000000000000000@g.us npm run probes:check:mutating
```

`PROBES_MUTATING_RESET_INVITE=1` additionally exercises invite-link reset and will invalidate the target group's current invite link.
`PROBES_MUTATING_HISTORY_PARTICIPANT_WIDS=user@c.us,...` additionally adds disposable test participants and sends recent history with `group.historyBundle.send`.

| Probe id | Risk | Internal modules / globals | Last confirmed whatsapp-web.js | Last confirmed WhatsApp Web build | Test requirements | Verification / fallback | Known failure modes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `session.webVersion.read` | read-only | `Debug.VERSION`, `Debug.VERSION_STR`, `Store.Conn`, `WWebJS.version` | 1.34.7 | 2.3000.1042609398 | Linked session | Returns best-effort build string; degraded when no build global exists | WhatsApp moves version metadata or strips debug globals |
| `session.pairingCode.request` | mutation | `AuthStore.PairingCodeLinkUtils`, `WAWebAltDeviceLinkingApi` | 1.34.7 | 2.3000.1042609398 | Unlinked/repairable test session and target phone number | Public `Client.requestPairingCode` is preferred when installed | Rate limit 429, pairing module delayed, module renamed |
| `poll.limits.detect` | read-only | `Store`, `WWebJS` | 1.34.7 | 2.3000.1042609398 | Linked session | Falls back to static platform validation when degraded | Limit constants renamed or nested beyond scan depth |
| `metadata.chatModel.read` | read-only | `WAWebCollections`, `WAWebWidFactory`, `WAWebFindChatAction`, `WWebJS.getChatModel` | 1.34.7 | 2.3000.1042609398 | Group/community visible to bot | Fallback after public `chat.groupMetadata`; no mutation | Chat not loaded, collection key changed, `getChatModel` unavailable |
| `metadata.groupCollection.read` | read-only | `WAWebCollections`, `WAWebWidFactory` | 1.34.7 | 2.3000.1042609398 | Group/community visible to bot | Fallback after public metadata and chat model | Group metadata collection renamed or update rejects |
| `community.linkedGroups.list` | read-only | `WAWap`, `WADeprecatedSendIq` | 1.34.7 | 2.3000.1042609398 | Community parent visible to bot | No public fallback; returns unsupported when IQ modules are unavailable | IQ namespace changes, response shape changes, bot lacks community access |
| `community.create` | mutation | `WAWebCommunityCreateJob`, `WAWebCommunityCreateUtils`, `WAWebCommunityCreateStore` | 1.34.7 | Unsupported on 2.3000.1042609398 | Disposable test account allowed to create communities | Normalizes returned community id; verification timestamp recorded on successful normalized result | Module/method renamed, create result lacks community id, account create limit |
| `community.group.link` | mutation | `WAWap`, `WADeprecatedSendIq` | 1.34.7 | Pending live confirmation | Disposable standalone group and parent community where bot is admin | Fails closed unless metadata or the parent linked-group list confirms the child is linked to the parent | IQ namespace changes, metadata cache lag, bot lacks community admin rights |
| `community.group.unlink` | dangerous mutation | `WAWap`, `WADeprecatedSendIq` | 1.34.7 | 2.3000.1042609398 | Disposable community child group | Fails closed unless public metadata confirms child is no longer linked to parent | IQ namespace changes, metadata cache lag, bot lacks community admin rights |
| `group.invite.reset` | dangerous mutation | `WAWebWidFactory`, `WAWebGroupInviteJob` | 1.34.7 | 2.3000.1042609398 | Disposable group/community where invite reset is allowed | Fails closed unless public invite-code read-back confirms a new/current code | Invite read-back unavailable, module renamed, bot lacks admin rights |
| `group.historyBundle.check` | read-only | `WAWebWidFactory`, `WAWebGroupHistoryGating` | 1.34.7 | 2.3000.1042618720 | Group visible to bot | Read-only preflight used before adding participants with history; prevents membership mutation when the target group is not history-send enabled | Sender gate disabled for group, module renamed |
| `group.historyBundle.send` | mutation | `WAWebWidFactory`, `WAWebWidToJid`, `WAWebGroupHistoryGating`, `WAWebGroupHistoryRestrictionHelper`, `WAWebSendHistoryBundleAction` | 1.34.7 | 2.3000.1042618720 | Disposable group with test participants not already present | Public add-participant result and participant metadata are verified before sending the private history bundle; bundle delivery itself has no public metadata read-back | Sender gate disabled for group, module renamed, participant add returns invite-only/non-member, bundle send rejects |
| `group.property.set` | mutation | `WWebJS.getChat`, `WAWebSetPropertyGroupAction` | 1.34.7 | 2.3000.1042609398 | Disposable group/community where bot is admin | Fails unless metadata read-back confirms expected field change | ServerStatusCodeError rejection, property key renamed, metadata lag, bot lacks admin rights |

When detection is `unsupported`, `degraded`, or `failed`, operator controls backed by that probe must be disabled. Dangerous mutations must fail closed if detection or verification is uncertain.
