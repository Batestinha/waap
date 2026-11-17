package storecheck

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
	"go.mau.fi/util/dbutil"
	"go.mau.fi/whatsmeow/store/sqlstore/upgrades"
)

// Run only against a disposable database. Each case owns one exact schema and
// drops it after verification; the production native store is never selected.
func TestContactUsernameUpgradePostgres(t *testing.T) {
	address := os.Getenv("WABP_SQLSTORE_TEST_URL")
	if address == "" {
		t.Skip("WABP_SQLSTORE_TEST_URL must point to a disposable wabp_sqlstore_test database")
	}
	u, err := url.Parse(address)
	if err != nil || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "wabp_sqlstore_test") {
		t.Fatal("refusing a database outside the disposable wabp_sqlstore_test namespace")
	}
	for _, state := range []string{"fresh", "legacy14", "partial14"} {
		t.Run(state, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			raw, err := sql.Open("postgres", address)
			if err != nil {
				t.Fatal(err)
			}
			defer raw.Close()
			raw.SetMaxOpenConns(1)
			schema := "wabp_username_" + state
			if _, err = raw.ExecContext(ctx, "CREATE SCHEMA "+schema); err != nil {
				t.Fatal(err)
			}
			defer func() {
				cleanup, done := context.WithTimeout(context.Background(), 10*time.Second)
				defer done()
				if _, err := raw.ExecContext(cleanup, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
					t.Error(err)
				}
			}()
			if _, err = raw.ExecContext(ctx, "SET search_path TO "+schema); err != nil {
				t.Fatal(err)
			}
			if state != "fresh" {
				ddl := "CREATE TABLE whatsmeow_version (version INTEGER, compat INTEGER); INSERT INTO whatsmeow_version VALUES (14, 14); CREATE TABLE whatsmeow_contacts (our_jid TEXT, their_jid TEXT, full_name TEXT"
				if state == "partial14" {
					ddl += ", username TEXT"
				}
				ddl += "); INSERT INTO whatsmeow_contacts (our_jid, their_jid, full_name) VALUES ('owner', 'contact', 'Retained name')"
				if _, err = raw.ExecContext(ctx, ddl); err != nil {
					t.Fatal(err)
				}
			}
			db, err := dbutil.NewWithDB(raw, "postgres")
			if err != nil {
				t.Fatal(err)
			}
			db.UpgradeTable = upgrades.Table
			db.VersionTable = "whatsmeow_version"
			for attempt := 0; attempt < 2; attempt++ {
				if err = db.Upgrade(ctx); err != nil {
					t.Fatalf("upgrade %d: %v", attempt, err)
				}
			}
			var version, columns int
			if err = raw.QueryRowContext(ctx, "SELECT version FROM whatsmeow_version").Scan(&version); err != nil || version != 15 {
				t.Fatalf("version=%d error=%v", version, err)
			}
			if err = raw.QueryRowContext(ctx, "SELECT count(*) FROM information_schema.columns WHERE table_schema=$1 AND table_name='whatsmeow_contacts' AND column_name='username'", schema).Scan(&columns); err != nil || columns != 1 {
				t.Fatalf("username columns=%d error=%v", columns, err)
			}
			if state != "fresh" {
				var name string
				if err = raw.QueryRowContext(ctx, "SELECT full_name FROM whatsmeow_contacts WHERE their_jid='contact'").Scan(&name); err != nil || name != "Retained name" {
					t.Fatalf("contact was not preserved: %q %v", name, err)
				}
			}
		})
	}
}
