# Telephony protocol (the console's copy)

The protocol between WABP's operator console and Greenhouse, the telephony platform that holds the bots' numbers.
Greenhouse, and the source of truth for this protocol, live in their own repository, `Batestinha/greenhouse`
(`protocol/src/index.ts`). This is protocol 2: every route starts with `/v2`, and the socket a request arrives on
names its consumer. WABP's console is an ordinary consumer (`wabp`): it sees and uses only the numbers Greenhouse's
admin gave it, and changes only their label, note and collection.

This copy is core: the console imports it, so a change here ships in a core release. Take changes from Greenhouse's
repository, and keep `tests/fixtures/telephony` (the Greenhouse the console's tests run against) at a commit that
speaks a protocol this copy understands. It is a verbatim copy, written against the zod API that zod 3.25 (WABP's)
and zod 4 (Greenhouse's) share.
