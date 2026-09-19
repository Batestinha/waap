package daemon

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

type memorySensitiveMessages struct {
	ids  map[string]bool
	fail bool
}

func TestSensitiveEditedMessageTargetIsExcludedBeforeJournalAfterRestart(t *testing.T) {
	registry := &memorySensitiveMessages{ids: map[string]bool{}}
	first := NewServer(Config{})
	first.sensitiveMessages = registry
	first.pollAccountID = "account"
	if err := first.registerSensitiveSend(context.Background(), "secret-original"); err != nil {
		t.Fatal(err)
	}
	restarted := NewServer(Config{})
	restarted.sensitiveMessages = registry
	restarted.pollAccountID = "account"
	event := privateObservationEvent("edit-id", &waE2E.Message{Conversation: proto.String("01234567")}, time.Now())
	event.RawMessage = &waE2E.Message{EditedMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ProtocolMessage: &waE2E.ProtocolMessage{
		Type:          waE2E.ProtocolMessage_MESSAGE_EDIT.Enum(),
		Key:           &waCommon.MessageKey{ID: proto.String("secret-original")},
		EditedMessage: &waE2E.Message{Conversation: proto.String("01234567")},
	}}}}
	if restarted.ingestMessageObservation(event, messageObservationHistory).action != messageIngestIgnore {
		t.Fatal("edited sensitive content entered history after restart")
	}
	if len(restarted.messages) != 0 || len(restarted.messageObservations) != 0 {
		t.Fatal("sensitive edit entered journal or observation cache")
	}
}

func (m *memorySensitiveMessages) RegisterSensitiveMessage(_ context.Context, account, id string) error {
	if m.fail {
		return errors.New("unavailable")
	}
	m.ids[account+":"+id] = true
	return nil
}
func (m *memorySensitiveMessages) ContainsSensitiveMessage(_ context.Context, account string, ids []string) (bool, error) {
	if m.fail {
		return false, errors.New("unavailable")
	}
	for _, id := range ids {
		if m.ids[account+":"+id] {
			return true, nil
		}
	}
	return false, nil
}
func TestSensitiveTextRegistersBeforeMutationAndRejectsEchoHistoryAndQuotedBodies(t *testing.T) {
	s := NewServer(Config{})
	bot, _ := parseJID("351900000002@s.whatsapp.net")
	chat, _ := parseJID("351900000001@s.whatsapp.net")
	s.client = &whatsmeow.Client{Store: &store.Device{ID: &bot}}
	registry := &memorySensitiveMessages{ids: map[string]bool{}}
	s.sensitiveMessages = registry
	s.pollAccountID = "account"
	var sentID types.MessageID
	s.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, _ *waE2E.Message, extra whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		if !registry.ids["account:"+string(extra.ID)] {
			t.Fatal("sensitive provenance not durable before send")
		}
		sentID = extra.ID
		return whatsmeow.SendResponse{ID: extra.ID, Timestamp: time.Now()}, nil
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/send/text", strings.NewReader(`{"chatId":"351900000001@s.whatsapp.net","text":"01234567","idempotencyKey":"otp-key","sensitiveContent":"authentication-code"}`))
	recorder := httptest.NewRecorder()
	s.Handler().ServeHTTP(recorder, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	for _, origin := range []messageObservationOrigin{messageObservationLive, messageObservationHistory} {
		event := &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: bot, IsFromMe: true}, ID: sentID, Timestamp: time.Now()}, Message: &waE2E.Message{Conversation: proto.String("01234567")}}
		if s.ingestMessageObservation(event, origin).action != messageIngestIgnore {
			t.Fatal("sensitive echo/history not suppressed")
		}
		event.Info.ID = "reply"
		event.Message = &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("thank you"), ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String(string(sentID)), QuotedMessage: &waE2E.Message{Conversation: proto.String("01234567")}}}}
		if s.ingestMessageObservation(event, origin).action != messageIngestIgnore {
			t.Fatal("quoted sensitive body not suppressed")
		}
	}
	if len(s.messages) != 0 || len(s.messageObservations) != 0 {
		t.Fatal("sensitive text entered journal or observation cache")
	}
}
