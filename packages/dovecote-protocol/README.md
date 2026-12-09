# Dovecote protocol (the console's copy)

The protocol between WABP's operator console and Dovecote, the phone-number platform that holds the bots' numbers.
Dovecote, and the source of truth for this protocol, live in their own repository, `Batestinha/dovecote`
(`protocol/src/index.ts`). This is protocol 2: every route starts with `/v2`, and the socket a request arrives on
names its consumer. WABP's console is an ordinary consumer (`wabp`): it sees and uses only the numbers Dovecote's
admin gave it, and changes only their label, note and collection.

This copy is core: the console imports it, so a change here ships in a core release. Take changes from Dovecote's
repository, and keep `tests/fixtures/dovecote` (the Dovecote the console's tests run against) at a commit that
speaks a protocol this copy understands. It is a verbatim copy, written against the zod API that zod 3.25 (WABP's)
and zod 4 (Dovecote's) share.
