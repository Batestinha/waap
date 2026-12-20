package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestSameChatQuoteCarriesOriginalMessage(t *testing.T) {
	for _, test := range []struct{ chat, sender string }{
		{"351900000001@s.whatsapp.net", "351900000001@s.whatsapp.net"},
		{"123456789@lid", "123456789@lid"},
		{"123456@g.us", "351900000001@s.whatsapp.net"},
	} {
		t.Run(test.chat, func(t *testing.T) {
			server := NewServer(Config{})
			chat, _ := parseJID(test.chat)
			sender, _ := parseJID(test.sender)
			id := "false_" + test.chat + "_cancel-id"
			if chat.Server == types.GroupServer {
				id += "_" + test.sender
			}
			raw := &waE2E.Message{Conversation: proto.String("/cancel")}
			server.messages[chat.String()] = []journalMessage{{message: rpc.NormalizedMessage{ID: id}, info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: sender}}, raw: raw}}
			info, err := sendContextInfo(id, true, nil, false, nil)
			if err != nil {
				t.Fatal(err)
			}
			quote, err := server.hydrateSendQuote(context.Background(), chat, info, id, true, nil)
			if err != nil {
				t.Fatal(err)
			}
			if quote.GetRemoteJID() != "" || quote.GetParticipant() != sender.String() || quote.GetStanzaID() != "cancel-id" || quote.GetQuotedMessage().GetConversation() != "/cancel" {
				t.Fatalf("incorrect quote: %v", quote)
			}
			quote.QuotedMessage.Conversation = proto.String("mutated")
			if raw.GetConversation() != "/cancel" {
				t.Fatal("quote mutated journal")
			}
		})
	}
}
func TestMissingQuoteFailsClosedOrOmitsReference(t *testing.T) {
	server := NewServer(Config{})
	chat, _ := parseJID("123@lid")
	id := "false_123@lid_missing"
	info, _ := sendContextInfo(id, true, nil, false, nil)
	if _, err := server.hydrateSendQuote(context.Background(), chat, info, id, true, nil); err == nil {
		t.Fatal("required missing quote accepted")
	}
	info, _ = sendContextInfo(id, false, []string{"456@s.whatsapp.net"}, false, nil)
	got, err := server.hydrateSendQuote(context.Background(), chat, info, id, false, nil)
	if err != nil || got.GetStanzaID() != "" || got.GetRemoteJID() != "" || len(got.GetMentionedJID()) != 1 {
		t.Fatalf("invalid best-effort quote: %v %v", got, err)
	}
	other, _ := parseJID("456@lid")
	info, _ = sendContextInfo(id, false, nil, false, nil)
	if _, err := server.hydrateSendQuote(context.Background(), other, info, id, false, nil); err == nil {
		t.Fatal("cross-chat quote accepted")
	}
}

func TestPrivateGroupReplyRetainsOriginalChatAndBody(t *testing.T) {
	server := NewServer(Config{})
	group, _ := parseJID("123@g.us")
	sender, _ := parseJID("456@lid")
	id := "false_123@g.us_original_456@lid"
	raw := &waE2E.Message{Conversation: proto.String("Original group text")}
	server.messages[group.String()] = []journalMessage{{message: rpc.NormalizedMessage{ID: id}, info: types.MessageInfo{MessageSource: types.MessageSource{Chat: group, Sender: sender}}, raw: raw}}
	info, _ := sendContextInfo(id, true, nil, false, nil)
	quote, err := server.hydrateSendQuote(context.Background(), sender, info, id, true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if quote.GetRemoteJID() != group.String() || quote.GetParticipant() != sender.String() || quote.GetStanzaID() != "original" || quote.GetQuotedMessage().GetConversation() != "Original group text" {
		t.Fatalf("invalid private reply quote: %v", quote)
	}
}

func TestSendQuoteOfOwnTextWithoutSnapshot(t *testing.T) {
	bot := types.NewJID("111", types.DefaultUserServer)
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{Store: &store.Device{ID: &bot}}
	var messages []*waE2E.Message
	server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		messages = append(messages, message)
		return whatsmeow.SendResponse{ID: "original", Sender: bot, Timestamp: time.Now()}, nil
	}
	const chat = "222@s.whatsapp.net"
	first := sendQuoteText(t, server, rpc.SendTextRequest{ChatID: chat, Text: "Original text"})
	if first.Code != http.StatusOK {
		t.Fatal(first.Body.String())
	}
	reply := sendQuoteText(t, server, rpc.SendTextRequest{ChatID: chat, Text: "Reply", QuotedMessageID: "true_" + chat + "_original", QuoteRequired: true})
	if reply.Code != http.StatusOK || len(messages) != 2 {
		t.Fatalf("reply was not sent: %s", reply.Body.String())
	}
	quote := messages[1].GetExtendedTextMessage().GetContextInfo()
	if quote.GetParticipant() != bot.String() || quote.GetQuotedMessage().GetConversation() != "Original text" {
		t.Fatalf("wrong quote: %v", quote)
	}
}

func TestSendQuoteSnapshotAfterRestart(t *testing.T) {
	bot := types.NewJID("111", types.DefaultUserServer)
	botLID := types.NewJID("999", types.HiddenUserServer)
	peerPN := types.NewJID("222", types.DefaultUserServer)
	peerLID := types.NewJID("888", types.HiddenUserServer)
	for _, tc := range []struct {
		name, destination, source, requestedID, storedID, author, participant, remote, kind string
		own                                                                                 bool
	}{
		{"own text", peerPN.String(), peerPN.String(), "true_222@s.whatsapp.net_orig", "true_222@s.whatsapp.net_orig", bot.String(), botLID.String(), "", "chat", true},
		{"group member", "123@g.us", "123@g.us", "false_123@g.us_orig_222@s.whatsapp.net", "false_123@g.us_orig_888@lid", peerLID.String(), peerLID.String(), "", "chat", false},
		{"own LID group", "123@g.us", "123@g.us", "true_123@g.us_orig", "true_123@g.us_orig_999@lid", botLID.String(), botLID.String(), "", "chat", true},
		{"private PN and LID", "222@c.us", peerLID.String(), "false_222@s.whatsapp.net_orig", "false_888@lid_orig", peerLID.String(), peerLID.String(), "", "chat", false},
		{"own private LID", peerLID.String(), peerLID.String(), "true_888@lid_orig", "true_888@lid_orig", bot.String(), botLID.String(), "", "chat", true},
		{"private group reply", peerPN.String(), "123@g.us", "false_123@g.us_orig_888@lid", "false_123@g.us_orig_888@lid", peerLID.String(), peerLID.String(), "123@g.us", "chat", false},
		{"image caption", peerPN.String(), peerPN.String(), "false_222@s.whatsapp.net_orig", "false_222@s.whatsapp.net_orig", peerPN.String(), peerLID.String(), "", "image", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := NewServer(Config{})
			server.client = &whatsmeow.Client{Store: &store.Device{ID: &bot, LID: botLID, LIDs: fakeLIDStore{
				lidByPN: map[types.JID]types.JID{peerPN: peerLID},
				pnByLID: map[types.JID]types.JID{peerLID: peerPN},
			}}}
			var quote *waE2E.ContextInfo
			server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
				quote = message.GetExtendedTextMessage().GetContextInfo()
				return whatsmeow.SendResponse{ID: "reply", Sender: bot, Timestamp: time.Now()}, nil
			}
			result := sendQuoteText(t, server, rpc.SendTextRequest{ChatID: tc.destination, Text: "Reply", QuotedMessageID: tc.requestedID, QuoteRequired: true,
				QuoteSnapshot: &rpc.SendQuoteSnapshot{MessageID: tc.storedID, ChatID: tc.source, AuthorWID: tc.author, FromMe: tc.own, MessageType: tc.kind, Body: "Archived content", HasMedia: tc.kind == "image"}})
			if result.Code != http.StatusOK {
				t.Fatal(result.Body.String())
			}
			if quote.GetParticipant() != tc.participant || quote.GetStanzaID() != "orig" || quote.GetRemoteJID() != tc.remote {
				t.Fatalf("incorrect quote key: %v", quote)
			}
			if tc.kind == "image" {
				image := quote.GetQuotedMessage().GetImageMessage()
				if image.GetCaption() != "Archived content" || image.GetURL() != "" || image.GetDirectPath() != "" || len(image.GetMediaKey()) != 0 {
					t.Fatalf("incorrect quoted image: %v", image)
				}
			} else if quote.GetQuotedMessage().GetConversation() != "Archived content" {
				t.Fatalf("incorrect quoted text: %v", quote)
			}
		})
	}
}

func TestSendQuoteRequiredFailureNeverMutatesProvider(t *testing.T) {
	const chat = "222@lid"
	const id = "false_222@lid_orig"
	for _, tc := range []string{"missing", "different stanza", "different chat", "wrong recipient", "suppressed", "view once", "expired"} {
		t.Run(tc, func(t *testing.T) {
			server := NewServer(Config{})
			server.client = &whatsmeow.Client{}
			server.textSendMutation = func(context.Context, *whatsmeow.Client, types.JID, *waE2E.Message, whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
				t.Fatal("provider mutation was called")
				return whatsmeow.SendResponse{}, nil
			}
			request := rpc.SendTextRequest{ChatID: chat, Text: "Reply", QuotedMessageID: id, QuoteRequired: true}
			if tc != "missing" {
				request.QuoteSnapshot = &rpc.SendQuoteSnapshot{MessageID: id, ChatID: chat, AuthorWID: chat, MessageType: "chat", Body: "Excluded content"}
			}
			switch tc {
			case "different stanza":
				request.QuoteSnapshot.MessageID = "false_222@lid_wrong"
			case "different chat":
				request.QuoteSnapshot.MessageID = "false_333@lid_orig"
				request.QuoteSnapshot.ChatID = "333@lid"
			case "wrong recipient":
				request.QuotedMessageID = "false_123@g.us_orig_333@lid"
				request.QuoteSnapshot.MessageID = request.QuotedMessageID
				request.QuoteSnapshot.ChatID = "123@g.us"
				request.QuoteSnapshot.AuthorWID = "333@lid"
			case "suppressed":
				server.sensitiveMessages = quoteSuppressionFixture{}
				server.pollAccountID = "fixture"
			case "view once":
				server.messages[chat] = []journalMessage{{
					message: rpc.NormalizedMessage{ID: id, Privacy: &rpc.NormalizedMessagePrivacy{ViewOnce: true}},
					raw:     &waE2E.Message{ImageMessage: &waE2E.ImageMessage{}},
				}}
			case "expired":
				server.messages[chat] = []journalMessage{{
					message: rpc.NormalizedMessage{ID: id},
					info:    types.MessageInfo{Timestamp: time.Now().Add(-time.Hour)},
					raw: &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
						Text: proto.String("Expired"), ContextInfo: &waE2E.ContextInfo{Expiration: proto.Uint32(60)},
					}},
				}}
			}
			result := sendQuoteText(t, server, request)
			if result.Code != http.StatusBadRequest || !strings.Contains(result.Body.String(), "quote_unavailable") || !strings.Contains(result.Body.String(), "Nothing was sent.") {
				t.Fatalf("missing quote failure: %d %s", result.Code, result.Body.String())
			}
		})
	}
}

func TestSendQuoteSnapshotOnNativeContent(t *testing.T) {
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{}
	server.persistInboundEvent = func(rpc.Event) error { return nil }
	var sent *waE2E.LocationMessage
	server.textSendMutation = func(_ context.Context, _ *whatsmeow.Client, _ types.JID, message *waE2E.Message, _ whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		sent = message.GetLocationMessage()
		return whatsmeow.SendResponse{ID: "reply", Timestamp: time.Now()}, nil
	}
	request := httptest.NewRequest(http.MethodPost, "/v1/chats/operate", strings.NewReader(`{
		"chatId":"222@lid","kind":"location","latitude":38,"longitude":-9,
		"quotedMessageId":"false_222@lid_orig","quoteRequired":true,
		"quoteSnapshot":{"messageId":"false_222@lid_orig","chatId":"222@lid","authorWid":"222@lid","messageType":"chat","body":"Where?"}
	}`))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK || sent.GetContextInfo().GetQuotedMessage().GetConversation() != "Where?" {
		t.Fatalf("location reply lost its quote: %d %s %v", recorder.Code, recorder.Body.String(), sent)
	}
}

type quoteSuppressionFixture struct{}

func (quoteSuppressionFixture) RegisterSensitiveMessage(context.Context, string, string) error {
	return nil
}

func (quoteSuppressionFixture) ContainsSensitiveMessage(_ context.Context, _ string, ids []string) (bool, error) {
	return len(ids) != 0 && ids[0] == "orig", nil
}

func sendQuoteText(t *testing.T, server *Server, input rpc.SendTextRequest) *httptest.ResponseRecorder {
	t.Helper()
	payload, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/v1/send/text", bytes.NewReader(payload)))
	return recorder
}

func TestQuotedMessageIDNormalizesOwnDeviceParticipant(t *testing.T) {
	info := &waE2E.ContextInfo{StanzaID: proto.String("orig"), Participant: proto.String("999:2@lid")}
	got := quotedMessageID(info, "123@g.us", []string{"999@lid"})
	if got != "true_123@g.us_orig_999@lid" {
		t.Fatalf("wrong own quote ID: %q", got)
	}
}
