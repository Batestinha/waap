package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestSensitiveInboundMessagesStayOutOfReplayStore(t *testing.T) {
	for _, message := range []rpc.NormalizedMessage{
		{Body: "Your verification code is 123456", Context: "private"},
		{Body: "password reset", Context: "private"},
		{Type: "view_once_image", Context: "group"},
		{Type: "image", Context: "private", HasMedia: true},
	} {
		if !isSensitiveInboundMessage(message) {
			t.Fatalf("message %#v was not classified sensitive", message)
		}
	}
	if isSensitiveInboundMessage(rpc.NormalizedMessage{Body: "Please create a poll for Friday", Context: "group"}) {
		t.Fatal("ordinary group poll request was classified sensitive")
	}
}

func TestInboundIdentifiersAreValidatedBeforeWriting(t *testing.T) {
	server := NewServer(Config{})
	writes := 0
	server.persistInboundEvent = func(rpc.Event) error { writes++; return nil }
	base := rpc.Event{Type: "message", DeliveryID: "source:revision", SourceEventID: "source", ChatID: "group@g.us", MessageID: "message"}
	for _, invalid := range []string{"source:\xff", "source:\x00revision", ""} {
		event := base
		event.DeliveryID = invalid
		if err := server.persistInbound(event); err == nil {
			t.Fatalf("accepted invalid delivery ID %q", invalid)
		}
	}
	if writes != 0 {
		t.Fatalf("invalid identifiers reached store %d times", writes)
	}
	if err := server.persistInbound(base); err != nil || writes != 1 {
		t.Fatalf("valid identifier was not stored: writes=%d error=%v", writes, err)
	}
}

func TestDurableInboundReplayAndRestartLimit(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("WABP_TEST_POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("WABP_TEST_POSTGRES_DSN is not configured")
	}
	registry, err := openSQLPollRegistry(context.Background(), "postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = registry.db.Close() })
	server := NewServer(Config{})
	server.polls = registry
	server.pollAccountID = fmt.Sprintf("watchdog-test-%d@c.us", time.Now().UnixNano())
	now := time.Now().UTC()
	for _, id := range []string{"first", "second", "old"} {
		stamp := now
		if id == "old" {
			stamp = now.Add(-16 * time.Minute)
		}
		event := rpc.Event{Type: "message", DeliveryID: id, SourceEventID: id, ChatID: "group@g.us", MessageID: id, MessageKind: rpc.MessageKindContent,
			NormalizedMessage: &rpc.NormalizedMessage{ID: id, ChatID: "group@g.us", Timestamp: stamp.Format(time.RFC3339Nano), Body: "poll request", Context: "group"}}
		if err := server.persistInbound(event); err != nil {
			t.Fatal(err)
		}
	}
	if err := server.persistInbound(rpc.Event{Type: "message", DeliveryID: "first", SourceEventID: "first", ChatID: "group@g.us", MessageID: "first"}); err != nil {
		t.Fatal(err)
	}

	call := func(method, path string, request any) *httptest.ResponseRecorder {
		var body []byte
		if request != nil {
			body, _ = json.Marshal(request)
		}
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, httptest.NewRequest(method, path, bytes.NewReader(body)))
		if recorder.Code != 200 {
			t.Fatalf("%s %s returned %d: %s", method, path, recorder.Code, recorder.Body.String())
		}
		return recorder
	}
	var pending rpc.PendingMessagesResponse
	if err := json.Unmarshal(call(http.MethodGet, "/v1/messages/pending", nil).Body.Bytes(), &pending); err != nil {
		t.Fatal(err)
	}
	if len(pending.Messages) != 2 || pending.Messages[0].Event.DeliveryID != "first" || pending.Messages[1].Event.DeliveryID != "second" || pending.PendingCount != 2 || pending.ReviewCount != 1 {
		t.Fatalf("pending replay = %#v", pending)
	}
	call(http.MethodPost, "/v1/messages/start", rpc.MessageReceiptRequest{DeliveryID: "first"})
	call(http.MethodPost, "/v1/messages/requeue", rpc.MessageReceiptRequest{DeliveryID: "first"})
	call(http.MethodPost, "/v1/messages/start", rpc.MessageReceiptRequest{DeliveryID: "first"})
	call(http.MethodPost, "/v1/messages/ack", rpc.MessageReceiptRequest{DeliveryID: "first", Status: "completed"})
	call(http.MethodPost, "/v1/messages/start", rpc.MessageReceiptRequest{DeliveryID: "second"})
	call(http.MethodPost, "/v1/messages/review", rpc.MessageReceiptRequest{DeliveryID: "second", Reason: "handler timeout"})
	if err := json.Unmarshal(call(http.MethodGet, "/v1/messages/pending", nil).Body.Bytes(), &pending); err != nil {
		t.Fatal(err)
	}
	if len(pending.Messages) != 0 || pending.PendingCount != 0 || pending.ReviewCount != 2 {
		t.Fatalf("post-receipt pending = %#v", pending)
	}
	var review struct {
		Messages []struct {
			Event rpc.Event `json:"event"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(call(http.MethodGet, "/v1/messages/review", nil).Body.Bytes(), &review); err != nil {
		t.Fatal(err)
	}
	if len(review.Messages) != 2 || review.Messages[0].Event.NormalizedMessage == nil {
		t.Fatalf("review messages = %#v", review)
	}
	if err := server.persistInbound(rpc.Event{Type: "message", DeliveryID: "fallback", SourceEventID: "fallback", ChatID: "group@g.us", MessageID: "fallback"}); err != nil {
		t.Fatal(err)
	}
	call(http.MethodPost, "/v1/messages/fallback-complete", rpc.MessageReceiptRequest{DeliveryID: "fallback"})
	var fallbackStatus string
	if err := registry.db.QueryRowContext(context.Background(), `SELECT status FROM wabp_inbound_messages WHERE account_id=$1 AND delivery_id='fallback'`, server.pollAccountID).Scan(&fallbackStatus); err != nil || fallbackStatus != "completed" {
		t.Fatalf("fallback receipt status=%q err=%v", fallbackStatus, err)
	}
	server.recordIngestionFailure(rpc.Event{DeliveryID: "fallback"}, fmt.Errorf("test persistence failure"))
	var incidentOutcome string
	if err := registry.db.QueryRowContext(context.Background(), `SELECT outcome FROM wabp_ingestion_incidents WHERE account_id=$1 AND delivery_id='fallback' ORDER BY id DESC LIMIT 1`, server.pollAccountID).Scan(&incidentOutcome); err != nil || incidentOutcome != "live_fallback" {
		t.Fatalf("ingestion incident outcome=%q err=%v", incidentOutcome, err)
	}
	for index := 0; index < 4; index++ {
		var decision struct {
			Allowed bool `json:"allowed"`
		}
		if err := json.Unmarshal(call(http.MethodPost, "/v1/watchdog/restart", rpc.WatchdogIncidentRequest{Kind: "test"}).Body.Bytes(), &decision); err != nil {
			t.Fatal(err)
		}
		if decision.Allowed != (index < 3) {
			t.Fatalf("restart %d allowed=%t", index+1, decision.Allowed)
		}
	}
}

func TestSettledInboundRowsArePrunedAndReviewRowsKept(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("WABP_TEST_POSTGRES_DSN"))
	if dsn == "" {
		t.Skip("WABP_TEST_POSTGRES_DSN is not configured")
	}
	ctx := context.Background()
	registry, err := openSQLPollRegistry(ctx, "postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = registry.db.Close() })
	account := fmt.Sprintf("retention-test-%d@c.us", time.Now().UnixNano())
	rows := []struct {
		id, status string
		age        time.Duration
	}{{"old-completed", "completed", 40 * 24 * time.Hour}, {"old-suppressed", "suppressed", 40 * 24 * time.Hour},
		{"recent-completed", "completed", 2 * 24 * time.Hour}, {"old-review", "review", 40 * 24 * time.Hour}, {"pending", "pending", 0}}
	for _, row := range rows {
		if _, err := registry.db.ExecContext(ctx, `INSERT INTO wabp_inbound_messages(account_id, delivery_id, event_json, status, received_at, finished_at)
			VALUES ($1, $2, '{}', $3, clock_timestamp() - make_interval(secs => $4), CASE WHEN $3 IN ('completed','suppressed','review') THEN clock_timestamp() - make_interval(secs => $4) END)`,
			account, row.id, row.status, row.age.Seconds()); err != nil {
			t.Fatal(err)
		}
	}
	removed, err := registry.pruneSettledInbound(ctx, account, inboundSettledRetention)
	if err != nil {
		t.Fatal(err)
	}
	if removed != 2 {
		t.Fatalf("removed %d rows, want the 2 old settled ones", removed)
	}
	kept := map[string]bool{}
	result, err := registry.db.QueryContext(ctx, `SELECT delivery_id FROM wabp_inbound_messages WHERE account_id = $1`, account)
	if err != nil {
		t.Fatal(err)
	}
	defer result.Close()
	for result.Next() {
		var id string
		if err := result.Scan(&id); err != nil {
			t.Fatal(err)
		}
		kept[id] = true
	}
	for _, id := range []string{"recent-completed", "old-review", "pending"} {
		if !kept[id] {
			t.Fatalf("%s was removed; only old completed or suppressed rows may go", id)
		}
	}
}
