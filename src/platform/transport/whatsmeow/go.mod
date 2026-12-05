module whatsapp-bot-platform/src/platform/transport/whatsmeow

go 1.26.0

toolchain go1.26.11

require (
	github.com/lib/pq v1.12.3
	github.com/redis/go-redis/v9 v9.24.1
	go.mau.fi/whatsmeow v0.0.0-20261116172437-19d61352436f
)

require (
	github.com/cespare/xxhash/v2 v2.3.0 // indirect
	go.uber.org/atomic v1.12.0 // indirect
)

require (
	filippo.io/edwards25519 v1.2.0 // indirect
	github.com/beeper/argo-go v1.1.2 // indirect
	github.com/coder/websocket v1.8.15 // indirect
	github.com/elliotchance/orderedmap/v3 v3.2.0 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/mattn/go-colorable v0.1.16 // indirect
	github.com/mattn/go-isatty v0.0.24 // indirect
	github.com/mattn/go-sqlite3 v1.14.53
	github.com/petermattis/goid v0.0.0-20261202000921-637b57f4e54c // indirect
	github.com/rs/zerolog v1.35.1 // indirect
	github.com/vektah/gqlparser/v2 v2.5.64 // indirect
	go.mau.fi/libsignal v0.2.3 // indirect
	go.mau.fi/util v0.11.1
	golang.org/x/crypto v0.59.0 // indirect
	golang.org/x/exp v0.0.0-20261201173642-769317750722 // indirect
	golang.org/x/image v0.48.0
	golang.org/x/net v0.63.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/sys v0.50.0
	golang.org/x/text v0.44.0 // indirect
	google.golang.org/protobuf v1.36.12
)

replace go.mau.fi/whatsmeow => ./internal/third_party/whatsmeow
