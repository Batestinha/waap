package storecheck

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/store/sqlstore/upgrades"
)

// The original upstream v14 bootstrap from d8960d9575d2.
//
//go:embed testdata/upstream-v14.sql
var schemaV14 string

type initialStore struct {
	name                    string
	version, compat         int
	username, nonce, secret bool
}

var stores = []initialStore{
	{name: "fresh"},
	{name: "legacy14", version: 14, compat: 8},
	{name: "partial14", version: 14, compat: 8, username: true},
	{name: "wabp15", version: 15, compat: 15, username: true},
	{name: "upstream15", version: 15, compat: 8, nonce: true},
	{name: "upstream16", version: 16, compat: 8, nonce: true, secret: true},
}

func execSQL(t *testing.T, ctx context.Context, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(ctx, query, args...); err != nil {
		t.Fatal(err)
	}
}

func seedStore(t *testing.T, ctx context.Context, db *sql.DB, state initialStore) {
	t.Helper()
	execSQL(t, ctx, db, schemaV14)
	execSQL(t, ctx, db, "CREATE TABLE whatsmeow_version (version INTEGER, compat INTEGER)")
	execSQL(t, ctx, db, "INSERT INTO whatsmeow_version VALUES ($1, $2)", state.version, state.compat)
	if state.username {
		execSQL(t, ctx, db, "ALTER TABLE whatsmeow_contacts ADD COLUMN username TEXT")
	}
	if state.nonce {
		execSQL(t, ctx, db, "ALTER TABLE whatsmeow_device ADD COLUMN companion_meta_nonce TEXT NOT NULL DEFAULT ''")
	}
	if state.secret {
		execSQL(t, ctx, db, "ALTER TABLE whatsmeow_chat_settings ADD COLUMN wasa_root_secret_id TEXT NOT NULL DEFAULT ''")
	}
	execSQL(t, ctx, db, `INSERT INTO whatsmeow_device (
		jid, registration_id, noise_key, identity_key, signed_pre_key, signed_pre_key_id, signed_pre_key_sig,
		adv_key, adv_details, adv_account_sig, adv_account_sig_key, adv_device_sig
	) VALUES ('owner',1,$1,$1,$1,1,$2,$1,$1,$2,$1,$2)`, make([]byte, 32), make([]byte, 64))
	execSQL(t, ctx, db, "INSERT INTO whatsmeow_contacts (our_jid, their_jid, full_name) VALUES ('owner','contact','Saved name')")
	execSQL(t, ctx, db, "INSERT INTO whatsmeow_sessions (our_jid, their_id, session) VALUES ('owner','contact',$1)", []byte("saved session"))
	execSQL(t, ctx, db, "INSERT INTO whatsmeow_chat_settings (our_jid, chat_jid) VALUES ('owner','chat')")
	if state.username {
		execSQL(t, ctx, db, "UPDATE whatsmeow_contacts SET username='saved username'")
	}
	if state.nonce {
		execSQL(t, ctx, db, "UPDATE whatsmeow_device SET companion_meta_nonce='saved nonce'")
	}
	if state.secret {
		execSQL(t, ctx, db, "UPDATE whatsmeow_chat_settings SET wasa_root_secret_id='saved secret'")
	}
}

func checkUpgrade(t *testing.T, ctx context.Context, db *sql.DB, dialect string, state initialStore) {
	t.Helper()
	if state.version != 0 {
		seedStore(t, ctx, db, state)
	}
	container := sqlstore.NewWithDB(db, dialect, nil)
	for attempt := 0; attempt < 2; attempt++ {
		if err := container.Upgrade(ctx); err != nil {
			t.Fatalf("upgrade %d: %v", attempt+1, err)
		}
	}
	var version, compat int
	if err := db.QueryRowContext(ctx, "SELECT version, compat FROM whatsmeow_version").Scan(&version, &compat); err != nil {
		t.Fatal(err)
	}
	// The previous WABP binary accepts newer schemas compatible down to v15.
	if version != len(upgrades.Table) || version < 16 || compat > 15 {
		t.Fatalf("unexpected upstream version %d, compatibility floor %d", version, compat)
	}
	if state.version == 0 {
		// Resolve all extension and upstream columns even on an empty database.
		execSQL(t, ctx, db, `SELECT username, companion_meta_nonce, wasa_root_secret_id
			FROM whatsmeow_contacts, whatsmeow_device, whatsmeow_chat_settings WHERE 1=0`)
		return
	}
	var name, nonce, secret string
	var username sql.NullString
	var session []byte
	err := db.QueryRowContext(ctx, `SELECT full_name, username, companion_meta_nonce, wasa_root_secret_id, session
		FROM whatsmeow_contacts, whatsmeow_device, whatsmeow_chat_settings, whatsmeow_sessions`).Scan(
		&name, &username, &nonce, &secret, &session)
	if err != nil {
		t.Fatal(err)
	}
	wantUsername := sql.NullString{}
	if state.username {
		wantUsername = sql.NullString{String: "saved username", Valid: true}
	}
	wantNonce, wantSecret := "", ""
	if state.nonce {
		wantNonce = "saved nonce"
	}
	if state.secret {
		wantSecret = "saved secret"
	}
	if name != "Saved name" || username != wantUsername || nonce != wantNonce || secret != wantSecret || !bytes.Equal(session, []byte("saved session")) {
		t.Fatal("upgrade changed stored contact, device, chat, or session data")
	}
}

func TestContactUsernameUpgradePostgres(t *testing.T) {
	address := os.Getenv("WABP_SQLSTORE_TEST_URL")
	if address == "" {
		t.Skip("WABP_SQLSTORE_TEST_URL must point to a disposable wabp_sqlstore_test database")
	}
	u, err := url.Parse(address)
	if err != nil || !strings.HasPrefix(strings.TrimPrefix(u.Path, "/"), "wabp_sqlstore_test") {
		t.Fatal("refusing a database outside the disposable wabp_sqlstore_test namespace")
	}
	for _, state := range stores {
		t.Run(state.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
			defer cancel()
			raw, err := sql.Open("postgres", address)
			if err != nil {
				t.Fatal(err)
			}
			defer raw.Close()
			raw.SetMaxOpenConns(1)
			schema := "wabp_username_" + state.name
			execSQL(t, ctx, raw, "CREATE SCHEMA "+schema)
			defer func() {
				cleanup, done := context.WithTimeout(context.Background(), 10*time.Second)
				defer done()
				execSQL(t, cleanup, raw, "DROP SCHEMA "+schema+" CASCADE")
			}()
			execSQL(t, ctx, raw, "SET search_path TO "+schema)
			checkUpgrade(t, ctx, raw, "postgres", state)
		})
	}
}
