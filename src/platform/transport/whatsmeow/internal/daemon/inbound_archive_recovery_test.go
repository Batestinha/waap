//go:build cgo

package daemon

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestArchiveRecoveryMessages(t *testing.T) {
	db, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE wabp_inbound_messages (
		arrival_order INTEGER PRIMARY KEY, account_id TEXT, received_at DATETIME,
		status TEXT, review_reason TEXT, event_json TEXT
	)`); err != nil {
		t.Fatal(err)
	}
	const account = "account"
	const chat = "room@g.us"
	from := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	until := from.Add(time.Minute)
	add := func(id, owner, chatID, status, reason string, received time.Time, kind rpc.MessageKind, privacy *rpc.NormalizedMessagePrivacy) {
		t.Helper()
		event := rpc.Event{Type: "message", MessageKind: kind, NormalizedMessage: &rpc.NormalizedMessage{
			ChatID: chatID, ID: id, Context: "group", Timestamp: from.Format(time.RFC3339), Body: "private payload", Privacy: privacy,
		}}
		payload, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO wabp_inbound_messages
			(account_id, received_at, status, review_reason, event_json) VALUES ($1,$2,$3,$4,$5)`,
			owner, received, status, reason, string(payload)); err != nil {
			t.Fatal(err)
		}
	}
	add("too-early", account, chat, "completed", "", from.Add(-time.Second), rpc.MessageKindContent, nil)
	add("other-account", "other", chat, "completed", "", from, rpc.MessageKindContent, nil)
	add("misrouted", account, chat, "suppressed", "different-account", from, rpc.MessageKindContent, nil)
	add("view-once", account, chat, "completed", "", from, rpc.MessageKindContent, &rpc.NormalizedMessagePrivacy{ViewOnce: true})
	add("disappearing", account, chat, "completed", "", from, rpc.MessageKindContent, &rpc.NormalizedMessagePrivacy{Disappearing: true})
	add("update", account, chat, "completed", "", from, rpc.MessageKindUpdate, nil)
	add("system", account, chat, "completed", "", from, rpc.MessageKindSystem, nil)
	add("deleted", account, "deleted@g.us", "completed", "", until, rpc.MessageKindContent, nil)
	add("at-start", account, chat, "review", "", from, rpc.MessageKindContent, nil)
	for i := 1; i < archiveRecoveryPageSize; i++ {
		add(fmt.Sprintf("message-%d", i), account, chat, "completed", "", until, rpc.MessageKindContent, nil)
	}
	add("at-end", account, chat, "suppressed", "stale-account-message", until, rpc.MessageKindContent, nil)
	add("too-late", account, chat, "completed", "", until.Add(time.Second), rpc.MessageKindContent, nil)

	server := NewServer(Config{})
	server.polls = &sqlPollRegistry{db: db}
	server.pollAccountID = account
	server.knownChats = &nativeChatList{deleted: map[string]time.Time{"deleted@g.us": until}}
	read := func(cursor string) archiveRecoveryPage {
		t.Helper()
		query := url.Values{"from": {from.Format(time.RFC3339)}, "until": {until.Format(time.RFC3339)}, "cursor": {cursor}}
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/v1/messages/archive-recovery?"+query.Encode(), nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("archive recovery returned %d: %s", recorder.Code, recorder.Body.String())
		}
		var page archiveRecoveryPage
		if err := json.Unmarshal(recorder.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	first := read("")
	if len(first.Messages) != archiveRecoveryPageSize-1 || first.Messages[0].ID != "at-start" || first.NextCursor == "" {
		t.Fatalf("unexpected first page: %#v", first)
	}
	for i, message := range first.Messages[1:] {
		if message.ID != fmt.Sprintf("message-%d", i+1) {
			t.Fatalf("unexpected row on first page: %#v", message)
		}
	}
	second := read(first.NextCursor)
	if len(second.Messages) != 2 || second.Messages[0].ID != "message-99" || second.Messages[1].ID != "at-end" || second.NextCursor != "" {
		t.Fatalf("unexpected second page: %#v", second)
	}
}
