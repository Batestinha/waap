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
	for index, id := range []string{"first", "second", "old"} {
		stamp := now
		if id == "old" {
			stamp = now.Add(-16 * time.Minute)
		}
		event := rpc.Event{Type: "message", DeliveryID: id, SourceEventID: id, MessageKind: rpc.MessageKindContent,
			NormalizedMessage: &rpc.NormalizedMessage{ID: id, ChatID: "group@g.us", Timestamp: stamp.Format(time.RFC3339Nano), Body: "poll request", Context: "group"}}
		if err := server.persistInbound(event); err != nil {
			t.Fatal(err)
		}
		if index < 2 {
			time.Sleep(time.Millisecond)
		}
	}
	if err := server.persistInbound(rpc.Event{Type: "message", DeliveryID: "first"}); err != nil {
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
