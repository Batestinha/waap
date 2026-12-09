# Native WhatsApp controls

Open the paperclip in **WhatsApp → Chats** on the selected account. **Form** opens a private inline form editor on both Personal and Business accounts. A recipient can open **Fill in form**, choose answers and submit them. In a conversation between two managed accounts, switching accounts shows that participant’s side. The shared archive keeps one copy. The message menu opens archived structured answers and tables.

## Account rollout

The paperclip offers reply buttons, selection lists, inline forms and media albums through linked providers. Image carousels require WhatsApp Web. Each control checks the selected account’s provider methods and the chat’s send permission. A disabled item explains its requirement. A **Published Business-app form** requires a verified Business account and the ID of an already published form. It uses the linked provider and needs no Meta Cloud binding.

Every native operation is available on every account, in the console and in flows. There is no per-account setting. A control is unavailable only when the account can't do it (a published form needs a Business account and Cloud Flows need a configured Cloud number) or when no connected provider offers its sending method.

Cloud Flow sends share the selected account's private-message limits with linked sends. When the account holds a send, the API returns HTTP 429 and a `Retry-After` header. Retry with the same request ID. Outbox requests and administrative commands use stable request IDs. After an ambiguous administrative dispatch, inspect the account or submission before authorizing a fresh request.

## Evidence by capability

| Capability | WABP route and observed behavior |
| --- | --- |
| Buttons and lists | whatsmeow encodes native and legacy variants. Test Bot 1 Business sent a quick reply and a single-select list to Giz.ela. The recipient tapped both on the Pixel. WABP decoded each selection and its parent. Messenger returned `menu_options` for the native list. WABP checks its selected ID against the quoted rows. Earlier fixture research also recorded ordinary-account controls. |
| Inline Business forms | A typed `inline-form` carries a ChoicePicker and the named `form_message` stanza. The recipient opened the card, chose Cobalt Juniper and submitted it. WABP decoded `choice=blue` against the exact parent. Two replays yielded one retained document. A fresh archive service returned the same answer after the companion restarted. A socket history request after reconnect did not rehydrate the old form in the recent-message cache. |
| Phone-published forms | `published-form` references the Business app's published form ID through `galaxy_message`. The prototype encoder and reply decoder have offline coverage. Test Bot 1 did not expose a native form editor or supply a published ID. |
| Official Cloud Flows | An independently configured Graph sender can manage drafts and assets, publish, and send interactive or template-based Flows. Signed webhooks retain submissions. Graph requests were simulated in the contract tests. Test Bot 1 had no Cloud phone binding for a live send. |
| Rich responses | The host reads tables from genuine unified layouts and legacy table metadata. The archive preserves cells and headings. Prior Pixel tests displayed an official assistant table and a stock-app forward. Synthetic native rich tables sent by an ordinary or Business user failed the recipient-rendering check, so WABP only reads them: there is no table control and no table flow output (a table sent as text never looked like one). |
| Media | whatsmeow sent a parent and two associated images. Giz.ela's Pixel showed one native album grid with two thumbnails. The browser carousel uses existing images from the same chat. Earlier Pixel tests verified carousel rendering and a selected card response. |
| Native events | The existing event composer creates an event. Web controls cover edit, cancellation and RSVP. Prior fixture tests confirmed a rendered event, Going response, attendance count and stock-app cancellation. Automated Web edits still require account-specific verification. |
| Community visibility | The Groups page reads subgroup visibility and supports choosing it on create or link. Prior fixture tests showed a hidden subgroup absent for a nonmember, then visible after an authorized unlink and relink. Link changes need community administration rights. |
| Privacy and default messages | This build read ten privacy fields. A fresh query confirmed the read-receipt change and restoration. The default disappearing timer returned a recognized duration. Prior primary-phone tests changed the default from Off to 24 hours and restored it. |
| Personal contact QR | Test Bot 1 returned a personal link that opened its private chat from Giz.ela's Messenger. Earlier fixture tests verified old-link invalidation and replacement. The sender's attempt to resolve its own share link was declined. |
| Usernames | Test Bot 1 returned an unassigned username and an availability result for a synthetic candidate. Claim, resolution and release need an eligible fixture. |
| Channels | This build listed Test Bot 1's subscribed Channels. Earlier fixture tests created a disposable Channel, published and edited a post, checked both versions as Giz.ela and deleted the Channel. Follows, reactions and administrator changes remain subject to account-specific qualification. |
| Status audiences and About | The Web controls read and change the saved audience. The console identifies the older socket list as unverified for effective delivery. Prior phone tests changed and restored the saved audience. The modern About write includes an emoji and expiry. Prior recipient checks saw the changed profile text and its restoration. This build read the Business profile's About. |

The December 5 test used a Pixel 7a on Android 17, Messenger 2.26.47.82, Business 2.26.47.79 and a new isolated Test Bot 1 companion. Its whatsmeow handshake version was 2.3000.1057478004. The captured layouts below are cropped to the synthetic fixture content. The provider receipts use truncated SHA-256 fingerprints of the serialized message IDs. The control was `66997f58109d59d0`, the form was `e9db07daa96ad719`, its reply was `a8f0dd3ba79bab40` and the album parent was `0bfe38182335c598`. [Submitted form](evidence/native-form-offer-20261205.png) · [Form answer](evidence/native-form-selection-20261205.png) · [Recipient album](evidence/native-album-20261205.png) · [List offered on the Pixel](evidence/native-list-offer-20261205.png) · [Selection sent by Giz.ela](evidence/native-list-selection-20261205.png)

## HTTP and binding configuration

The operator account must have full access to the new account controls. Use the normal console session and CSRF header for authenticated mutations. Inspect the catalog to discover server-validated parameters and availability for the selected binding.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/whatsapp/native-capabilities?runtimeBindingId=…` | Localized catalog, fixture evidence and enabled actions |
| `POST /api/v1/whatsapp/messages` | Queue an operator message with a request UUID, runtime binding, chat and typed content |
| `POST /api/v1/whatsapp/account-operations` | Execute a typed account or Channel action with a request UUID |
| `POST /api/v1/whatsapp-accounts/:runtimeBindingId/cloud-flows` | Inspect, manage or send an official Flow with a request UUID |
| `GET /api/v1/whatsapp-accounts/:runtimeBindingId/cloud-flows/submissions/:requestId` | Read a retained completion for the original send |
| `GET/POST /webhooks/whatsapp/flows/:runtimeBindingId` | Meta verification challenge and HMAC-signed completion delivery |
| `GET /api/v1/providers/native-coverage` | Compare upstream entries, reviewed operations and retained-provider ports |

Mount a secret-manager-provided JSON file inside the console and set `WABP_CLOUD_FLOWS_BINDINGS_FILE` to its path. Each array entry has `runtimeBindingId`, `wabaId`, `phoneNumberId`, `graphVersion`, `accessToken`, `appSecret`, `verifyToken` and a `recipients` allowlist of international digits. The runtime binding must map uniquely to the Cloud phone. The handler verifies WABA, phone, allowed sender, callback signature, flow token and originating message. Repeated signed delivery preserves the first completion. [Meta's Flow management collection](https://www.postman.com/meta/whatsapp-business-platform/request/ze1wmk6/get-flow)

## Provider research

The reproducible survey indexed 2,248 callable or discriminated source entries across ten pinned repositories. It found 1,868 distinct source names and mapped a reviewed subset to 92 semantic operations. Each entry records its repository, revision, license, source path and line. Unmapped names remain visible in the counts. These numbers measure source surfaces. Device qualification is recorded separately.

Among the reviewed upstreams, Web plus whatsmeow plus zapo covers 89 of the 92 operations. The two retained families, whatsmeow and Web, cover 83 upstream. WABP adds eight operations on whatsmeow: six account operations, the Business catalog read (moved from Baileys on 12-09) and native albums. That makes 91, and synthetic rich authoring remains the gap. Baileys, removed on 12-09, covered nothing beyond these. `--from-inventory ops/native-provider-inventory.json` regenerates the report offline from the recorded names. Zapo, wa-js and REST wrappers are counted by the underlying provider family. The GPL fork served as a research reference. [Reproducible inventory](../ops/native-provider-inventory.json) · [Operation mappings](../scripts/native-provider-operations.json) · [Survey script](../scripts/inventory-native-providers.py)

The inline form reference, whatsmeow experiment and rich-response builder illustrate the different levels of evidence. A wire encoder establishes a format. Recipient interaction establishes that the account and client can use it. [Inline form example](https://github.com/jobasfernandes/zapo-interactive-examples/blob/3919a0ce13722fbd0bbcb019bb68dc553323de3e/src/examples/form.ts#L13) · [whatsmeow published-form experiment](https://github.com/tulir/whatsmeow/issues/1241) · [Rich table builder](https://github.com/raoltech/baileys/blob/85683979188851789af85f0aec609bd3ca03cc41/src/Builders/index.js#L659)
