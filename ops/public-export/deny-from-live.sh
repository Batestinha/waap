#!/bin/sh
# Writes the export's deny list to $1 (outside every repository): numeric WhatsApp identifiers (user parts of
# identity and chat ids, account phone numbers) and full display names from the live database. Read-only.
set -eu
OUT=$1
ssh -o BatchMode=yes strongsidecar 'sudo -n docker exec -i whatsapp-bot-platform-postgres-1 sh -c "psql -U \$POSTGRES_USER -d \$POSTGRES_DB -At"' <<'SQL' | python3 -c '
import re, sys
skip = {"Operator Console", "Test Group", "Topo & Maré"}
out = set()
for line in sys.stdin:
    kind, _, value = line.rstrip("\n").partition("|")
    value = value.strip()
    if kind == "id":
        if re.fullmatch(r"\d{8,}", value): out.add(value)
    elif value and value not in skip and re.fullmatch(r"[A-ZÀ-Ý][\w\x27.-]+(?: [A-ZÀ-Ý][\w\x27.-]+)+", value):
        out.add(value)
print("\n".join(sorted(out)))
' > "$OUT"
select 'id|'||split_part(split_part(wid,'@',1),':',1) from "WaIdentity"
union select 'id|'||split_part(split_part(wid,'@',1),':',1) from "WaIdentityAlias"
union select 'id|'||split_part(split_part(split_part("chatId",'@',1),':',1),'-',1) from "WaChat"
union select 'id|'||split_part(split_part("chatId",'@',1),'-',1) from "GroupRegistry"
union select 'id|'||ltrim(coalesce("phoneNumber",''),'+') from "WhatsAppAccount"
union select 'name|'||"displayName" from "WaIdentity" where "displayName" is not null
union select 'name|'||"displayName" from "WaContactSnapshot" where "displayName" is not null
union select 'name|'||coalesce("displayName",'') from "WhatsAppAccount";
SQL
echo "$(wc -l < "$OUT") deny entries in $OUT"
