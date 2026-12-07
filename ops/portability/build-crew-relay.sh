#!/usr/bin/env bash
# Builds the crew relay (cmd/wabp-crew-relay) the same way as the lifecycle broker: static, reproducible.
set -Eeuo pipefail

[[ $# == 1 && "$1" == /* ]] || {
  printf 'usage: %s /absolute/output/path\n' "$0" >&2
  exit 64
}
output=$1
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
[[ ! -e "$output" ]] || {
  printf 'refusing to overwrite %s\n' "$output" >&2
  exit 73
}
install -d -m 0755 "$(dirname -- "$output")"
(
  cd "$root/src/platform/transport/whatsmeow"
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags='-s -w -buildid=' -o "$output" ./cmd/wabp-crew-relay
)
chmod 0755 "$output"
