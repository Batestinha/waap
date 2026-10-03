package daemon

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestPostgresAdvisoryLockKeyIsPostgresTextSafe(t *testing.T) {
	key := postgresAdvisoryLockKey(
		"poll-receipt-history",
		"account\x00id",
		"message\x00id",
	)

	if strings.IndexByte(key, 0) >= 0 {
		t.Fatalf("advisory lock key contains a PostgreSQL-invalid NUL byte: %q", key)
	}
	if !utf8.ValidString(key) {
		t.Fatalf("advisory lock key is not valid UTF-8: %q", key)
	}
}

func TestPostgresAdvisoryLockKeyPreservesComponentBoundaries(t *testing.T) {
	keys := []string{
		postgresAdvisoryLockKey("scope", "ab", "c"),
		postgresAdvisoryLockKey("scope", "a", "bc"),
		postgresAdvisoryLockKey("scope", "a", "b", "c"),
		postgresAdvisoryLockKey("scope", "a:b", "c"),
	}
	seen := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		if _, exists := seen[key]; exists {
			t.Fatalf("distinct advisory lock component sequences produced duplicate key %q", key)
		}
		seen[key] = struct{}{}
	}
}
