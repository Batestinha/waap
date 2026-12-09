# Telephony protocol (the console's copy)

The protocol between WABP's operator console and Columbarium, the telephony platform that holds the bots' numbers.
Columbarium, and the source of truth for this protocol, live in their own repository, `Batestinha/columbarium`
(`protocol/src/index.ts`). This is protocol 2: every route starts with `/v2`, and the socket a request arrives on
names its consumer. WABP's console is an ordinary consumer (`wabp`): it sees and uses only the numbers Columbarium's
admin gave it, and changes only their label, note and collection.

This copy is core: the console imports it, so a change here ships in a core release. Take changes from Columbarium's
repository, and keep `tests/fixtures/telephony` (the Columbarium the console's tests run against) at a commit that
speaks a protocol this copy understands. It is a verbatim copy, written against the zod API that zod 3.25 (WABP's)
and zod 4 (Columbarium's) share.
