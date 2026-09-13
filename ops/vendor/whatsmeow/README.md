# Whatsmeow reconstruction

`provenance.json` records pristine upstream module bytes, Go checksums, the upstream license and the ordered local patch set. The first patch reproduces the existing protocol and contact changes. The second adds verified checksums for nine already-selected indirect dependencies. Neither patch upgrades Whatsmeow or changes an existing database migration.

The image build downloads the exact upstream ZIP through Docker's checksum gate and runs `verify.go` before compiling the daemon. The verifier authenticates both the archive and Go normalized checksums, applies patches to a private temporary copy, and compares every reconstructed and vendored file. A missing file, changed upstream byte, patch conflict, unexplained local difference or changed license fails the build.

To verify an already downloaded ZIP locally:

```sh
go run ops/vendor/whatsmeow/verify.go --upstream-zip /private/verified-upstream.zip
```

Dependency maintenance may advance this upstream version. Fetch and verify the candidate upstream, apply the ordered patches, review conflicts and upstreamed changes, regenerate provenance and run the affected protocol and accepted-write rollback tests. Keep previous archives and source evidence for retained releases. Do not replace an existing published artifact or automatically drop a conflicting patch.
