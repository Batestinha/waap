#!/bin/sh
set -eu

# Use the packaged engines. The rehearsal network has no internet access.
set -- /app/node_modules/.prisma/client/query-engine-*
test "$#" = 1 && test -x "$1" || exit 1
export PRISMA_QUERY_ENGINE_BINARY="$1"
set -- /app/node_modules/@prisma/engines/schema-engine-*
test "$#" = 1 && test -x "$1" || exit 1
export PRISMA_SCHEMA_ENGINE_BINARY="$1"
exec npm run prisma:migrate
