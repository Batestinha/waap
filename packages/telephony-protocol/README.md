# Telephony protocol (the console's copy)

The protocol between WABP's operator console and the telephony service. The service, and the source of truth
for this protocol, live in their own repository, `Batestinha/telephony` (`protocol/src/index.ts`). WABP's console
is one of the service's consumers.

This copy is core: the console imports it, so a change here ships in a core release. Take changes from the
service's repository, and keep `tests/fixtures/telephony` (the service the console's tests run against) at a
commit that speaks a protocol this copy understands.
