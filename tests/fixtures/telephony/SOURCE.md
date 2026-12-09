# Columbarium (test fixture)

Columbarium, the telephony platform that holds the bots' numbers, lives in its own repository,
`Batestinha/columbarium`. WABP's console is one of its consumers. These files are copied from it, unchanged, so
`tests/telephony.test.ts` keeps driving the console's client (`src/platform/telephony/client.ts`) against the real
service, with the service's own scripted modem and card (`service/test/fakes.ts`).

- Source: `Batestinha/columbarium` at `52d054e029bd21ec5663ed7b9d699b58fa8c57a5` (protocol 2 only)
- Copied: `protocol/src/index.ts`, `service/src/` (without `main.ts`, `cli.ts`, `client.ts` and `seeds.ts`: the process
  entry points and what only they use),
  `service/test/fakes.ts`, and `deploy/topomare/consumers.json`, whose WhatsApp watch a test compares with the
  console's `WHATSAPP_CODE`

They are test code only: the console imports its own copy of the protocol, `packages/telephony-protocol`, which
changes only in a core release. To test against a newer Columbarium, copy the same files from that commit and update
the commit above:

```sh
rev=<commit>; src=<checkout of Batestinha/columbarium>; dst=tests/fixtures/telephony
git -C "$src" show "$rev:protocol/src/index.ts" > $dst/protocol/src/index.ts
for f in at callers consumers euicc modem otp pdu retention server service store; do
  git -C "$src" show "$rev:service/src/$f.ts" > "$dst/service/src/$f.ts"
done
git -C "$src" show "$rev:service/test/fakes.ts" > $dst/service/test/fakes.ts
git -C "$src" show "$rev:deploy/topomare/consumers.json" > $dst/deploy/topomare/consumers.json
```
