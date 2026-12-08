# Telephony service (test fixture)

The telephony service now lives in its own repository, `Batestinha/telephony`. WABP's console is its first
consumer. These files are copied from it, unchanged, so `tests/telephony.test.ts` keeps driving the console's
client (`src/platform/telephony/client.ts`) against the real service, with the service's own scripted modem and
card (`service/test/fakes.ts`).

- Source: `Batestinha/telephony` at `9f99a20ed5367000ec80ef836fe56194b01be50d` (protocol 2, #1)
- Copied: `protocol/src/index.ts`, `service/src/` (without `main.ts`, the process entry point), `service/test/fakes.ts`

They are test code only: the console imports its own copy of the protocol, `packages/telephony-protocol`, which
changes only in a core release. To test against a newer service, copy the same files from that commit and
update the commit above:

```sh
rev=<commit>; src=<checkout of Batestinha/telephony>
git -C "$src" show "$rev:protocol/src/index.ts" > tests/fixtures/telephony/protocol/src/index.ts
for f in at consumers euicc modem otp pdu retention server service store; do
  git -C "$src" show "$rev:service/src/$f.ts" > "tests/fixtures/telephony/service/src/$f.ts"
done
git -C "$src" show "$rev:service/test/fakes.ts" > tests/fixtures/telephony/service/test/fakes.ts
```
