# Whatsmeow reconstruction

`provenance.json` records pristine upstream module bytes, Go checksums, the upstream license and the ordered local patch set. The November 16 upstream pin supplies group creation, participant phone-number resolution and join approvals. The local patches retain protocol and contact behavior, complete the upstream dependency checksums, support sticker-pack uploads and limit how long a stalled incoming handler holds the queue to ten seconds.

WABP's historical schema v15 added a contact username. Upstream v15 added a device nonce. The native store checks for the nonce inside the upstream v15-to-v16 transaction and maintains usernames separately when opening the upgraded store. The store fixtures exercise fresh, v14, partially upgraded v14, WABP v15 and upstream v15/v16 databases with retained session data.

The image build downloads the exact upstream ZIP through Docker's checksum gate and runs `verify.go` before compiling the daemon. The verifier authenticates both the archive and Go normalized checksums, applies patches to a private temporary copy, and compares every reconstructed and vendored file. A missing file, changed upstream byte, patch conflict, unexplained local difference or changed license fails the build.

To verify an already downloaded ZIP locally:

```sh
go run ops/vendor/whatsmeow/verify.go --upstream-zip /private/verified-upstream.zip
```

Dependency maintenance may advance this upstream version. Fetch and verify the candidate upstream, apply the ordered patches, review conflicts and upstreamed changes, regenerate provenance and run the affected protocol and accepted-write rollback tests. Keep previous archives and source evidence for retained releases. Do not replace an existing published artifact or automatically drop a conflicting patch.
