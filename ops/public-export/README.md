# Public export (private)

The public repository `Batestinha/whatsapp-bot-platform` is exported from a released commit of this private
repository. Nothing here is published.

    sh ops/public-export/deny-from-live.sh <scratch>/deny.txt         # live identifiers and full names, never committed
    python3 ops/public-export/export.py --rev <released commit> --out <empty dir> --deny <scratch>/deny.txt

Then commit the exported tree on top of the public repository's main (one commit per release, "Release <date>").
`export.py` lists what stays private, the one transform (synthetic IDs in the vendored whatsmeow test, with
recomputed pins) and the checks that must pass.
