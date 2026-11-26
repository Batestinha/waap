//go:build cgo

package storecheck

import (
	"database/sql"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

func TestContactUsernameUpgradeSQLite(t *testing.T) {
	for _, state := range stores {
		t.Run(state.name, func(t *testing.T) {
			raw, err := sql.Open("sqlite3", ":memory:?_foreign_keys=on")
			if err != nil {
				t.Fatal(err)
			}
			defer raw.Close()
			raw.SetMaxOpenConns(1)
			checkUpgrade(t, t.Context(), raw, "sqlite3", state)
		})
	}
}
