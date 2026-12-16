# Account companions

WAAP reserves a Whatsmeow virtual desktop for each account. A fresh registration advertises its assigned WAAP model (for example, `waap Desktop 00001`), manufacturer WAAP, Chrome and the Debian 12 OS version. The device model persists on reconnect. The phone-code label is `Chrome (Linux)`. Existing linked devices adopt their reserved model the next time they pair. The WhatsApp Web client version, signature keys and rate limits continue to come from the normal transport.

The migration reserves slots for existing accounts. A new linking session can reserve its own slot before it has an authenticated account. After the phone is verified, the session and its reservation move to that account together. An interrupted pairing is recoverable using the public identity-key digest saved with the reservation. Use the existing account's link workflow to replace its credentials.

## Route selection

The operator console writes a short-lived policy next to the primary-device socket. The host resolves a managed account's number against its **currently registered** primary slot, then uses that Android app and user's active route. Accounts sharing the same app inherit the same exit. An explicit host route stays a host route. An ambiguous registration, an unapplied assignment or a down tunnel blocks a protected connection.

For a primary phone outside the managed device, choose **External primary exit** on the account's Primary device panel. The panel reports the phone route as unverified. It shows the reserved model, whether it has been applied, and the host's route and worker state. A provisional session can also be mapped before its first QR pairing. Onboarding by number can derive a route as soon as the primary registers.

## Rollout

1. Apply the Prisma migration and release the console and account runtime with `WABP_COMPANION_ROUTING=report` (the default). Release the matched viewer and host integration. Check the reported route for each account against its current primary. Recording a route does not reconnect a linked device.
2. On the host, enable a worker for one noncritical slot with a confirmed route. Wait for its state to be `ready`. Each worker uses the existing viewer image and the account's own network namespace, resolver and workspace directories.
3. Set `WABP_COMPANION_ROUTING=slots:3` (substitute the reserved numeric slot) on the console and managed account runtime deployment. The console propagates this setting to its managed runtime descriptors. Use a normal reconnect in an approved window. Allow the device model to take effect at the next natural pairing. A comma-separated slot list stages more accounts. `enforce` scopes every slot, including new linking sessions.
4. Verify the configured slot on both the bot and console. Exercise the usual pairing or reconnect, workspace and compatibility-check entry points for the canary. Promote after the selected exit and worker lifecycle are confirmed on that installation.

The bot/linker connects to its worker over the read-only `companion-egress` mount. The console delegates Chromium through the central viewer, which still owns the global browser, camera and profile reservations. The same worker carries browser DNS, HTTPS, WebSocket and UDP. The Go transport uses its CONNECT socket for pre-login, version checks, the logged-in socket and media. An unavailable worker stops these paths. A status of `ready` confirms local worker configuration and sockets. Verify the observed public IP separately during canary acceptance.

For a protected rollback, keep the WAAP enforcement setting and withdraw the affected host worker. Its forwarding lease expires and the connection stops. Restore the worker to resume. Pause the selected bot and workspace before deliberately returning that account to the legacy direct transport. Keep the profile rows and the Whatsmeow credential store throughout a binary rollback.
