package daemon

import (
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"testing"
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
			quote, err := server.hydrateSendQuote(chat, info, id, true)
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
	if _, err := server.hydrateSendQuote(chat, info, id, true); err == nil {
		t.Fatal("required missing quote accepted")
	}
	info, _ = sendContextInfo(id, false, []string{"456@s.whatsapp.net"}, false, nil)
	got, err := server.hydrateSendQuote(chat, info, id, false)
	if err != nil || got.GetStanzaID() != "" || got.GetRemoteJID() != "" || len(got.GetMentionedJID()) != 1 {
		t.Fatalf("invalid best-effort quote: %v %v", got, err)
	}
	other, _ := parseJID("456@lid")
	info, _ = sendContextInfo(id, false, nil, false, nil)
	if _, err := server.hydrateSendQuote(other, info, id, false); err == nil {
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
	quote, err := server.hydrateSendQuote(sender, info, id, true)
	if err != nil {
		t.Fatal(err)
	}
	if quote.GetRemoteJID() != group.String() || quote.GetParticipant() != sender.String() || quote.GetStanzaID() != "original" || quote.GetQuotedMessage().GetConversation() != "Original group text" {
		t.Fatalf("invalid private reply quote: %v", quote)
	}
}
