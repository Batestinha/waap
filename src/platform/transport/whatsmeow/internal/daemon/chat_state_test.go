package daemon

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	pointer "go.mau.fi/util/ptr"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestChatStateReceiptMapping(t *testing.T) {
	s := NewServer(Config{})
	_, eventsOut := s.broker.Subscribe()
	at := time.Unix(1_750_000_000, 0)
	chat := types.NewJID("123", types.GroupServer)
	receipt := &events.Receipt{
		MessageSource: types.MessageSource{Chat: chat, IsGroup: true, Sender: types.NewADJID("987", 0, 4)},
		MessageIDs:    []string{"one", "two"}, Timestamp: at, Type: types.ReceiptTypeRead,
	}
	s.handleWhatsmeowEvent(receipt)
	s.flushChatReceipts()
	out := <-eventsOut
	if out.Type != "receipt" || len(out.Receipts) != 1 {
		t.Fatalf("receipt frame = %#v", out)
	}
	got := out.Receipts[0]
	if got.Type != "read" || got.ChatID != "123@g.us" || got.Participant != "987@c.us" ||
		len(got.MessageIDs) != 2 || got.At != stateTime(at) {
		t.Fatalf("receipt = %#v", got)
	}
	receipt.Sender = types.NewADJID("654", types.LIDDomain, 4)
	receipt.SenderAlt = types.NewADJID("987", 0, 4)
	linked, _ := s.mapChatReceipt(receipt)
	if linked == nil || linked.Participant != got.Participant || linked.ParticipantAlias != "654@lid" {
		t.Fatalf("PN and LID did not share the receipt identity: %#v", linked)
	}
	receipt.Type, receipt.IsFromMe = types.ReceiptTypeReadSelf, true
	s.handleWhatsmeowEvent(receipt)
	out = <-eventsOut
	if out.Type != "chat_state" || len(out.Receipts) != 0 || len(out.ChatStates) != 1 ||
		out.ChatStates[0].ReadThroughAt != stateTime(at) || *out.ChatStates[0].MarkedUnread {
		t.Fatalf("own device frame = %#v", out)
	}
	receipt.Type = types.ReceiptTypeDelivered
	if tick, state := s.mapChatReceipt(receipt); tick != nil || state != nil {
		t.Fatalf("own device delivery leaked: %#v %#v", tick, state)
	}
}

func TestPhoneStarAndUnstarPublishMessageState(t *testing.T) {
	s := NewServer(Config{})
	_, eventsOut := s.broker.Subscribe()
	at := time.Unix(1_750_000_000, 0)
	for _, test := range []struct {
		jid     types.JID
		chatID  string
		starred bool
	}{
		{types.NewADJID("987", 0, 4), "987@c.us", true},
		{types.NewADJID("654", types.LIDDomain, 4), "654@lid", false},
	} {
		s.handleWhatsmeowEvent(&events.Star{
			ChatJID: test.jid, MessageID: "target", Timestamp: at, IsFromMe: true,
			Action: &waSyncAction.StarAction{Starred: pointer.Ptr(test.starred)},
		})
		select {
		case out := <-eventsOut:
			want := rpc.MessageStar{ChatID: test.chatID, StanzaID: "target", At: stateTime(at), FromMe: true, Starred: test.starred}
			if out.Type != "message_star" || out.MessageStar == nil || *out.MessageStar != want {
				t.Fatalf("star event = %#v, want %#v", out, want)
			}
		default:
			t.Fatal("star event was not published")
		}
		at = at.Add(time.Second)
	}
}

func TestChatStateAppStateMappingAndHistorySeed(t *testing.T) {
	s := NewServer(Config{})
	_, eventsOut := s.broker.Subscribe()
	at := time.Unix(1_750_000_000, 0)
	jid := types.NewJID("987", types.DefaultUserServer)
	s.handleWhatsmeowEvent(&events.Pin{JID: jid, Timestamp: at, FromFullSync: true,
		Action: &waSyncAction.PinAction{Pinned: pointer.Ptr(true)}})
	pin := (<-eventsOut).ChatStates[0]
	if pin.ChatID != "987@c.us" || !*pin.Pinned || !pin.FromFullSync {
		t.Fatalf("pin = %#v", pin)
	}
	s.handleWhatsmeowEvent(&events.MarkChatAsRead{JID: jid, Timestamp: at, Action: &waSyncAction.MarkChatAsReadAction{
		Read: pointer.Ptr(true), MessageRange: &waSyncAction.SyncActionMessageRange{LastMessageTimestamp: pointer.Ptr(at.Unix() - 3)},
	}})
	read := (<-eventsOut).ChatStates[0]
	if read.ReadThroughAt != stateTime(at.Add(-3*time.Second)) || *read.MarkedUnread {
		t.Fatalf("read marker = %#v", read)
	}
	s.handleWhatsmeowEvent(&events.Mute{JID: jid, Timestamp: at, Action: &waSyncAction.MuteAction{Muted: pointer.Ptr(false)}})
	mute, _ := json.Marshal((<-eventsOut).ChatStates[0])
	if !strings.Contains(string(mute), `"mutedUntil":null`) {
		t.Fatalf("unmute = %s", mute)
	}
	s.publishHistoryUnread(&events.HistorySync{Data: &waHistorySync.HistorySync{
		SyncType: waHistorySync.HistorySync_FULL.Enum(),
		Conversations: []*waHistorySync.Conversation{
			{ID: pointer.Ptr(jid.String()), UnreadCount: pointer.Ptr(uint32(0)), MarkedAsUnread: pointer.Ptr(false), LastMsgTimestamp: pointer.Ptr(uint64(at.Unix()))},
			{ID: pointer.Ptr("456@g.us")},
		},
	}})
	history := (<-eventsOut).ChatStates
	if len(history) != 1 || *history[0].SeededUnread != 0 || *history[0].MarkedUnread || history[0].At != stateTime(at) ||
		history[0].ReadThroughAt != "" {
		t.Fatalf("history seed = %#v", history)
	}
}

func TestChatStatePrimaryPhonePrivateMessageKeepsCommandEvidenceSeparate(t *testing.T) {
	phone := types.NewJID("111", types.DefaultUserServer)
	peer := types.NewJID("222", types.HiddenUserServer)
	event := &events.Message{Info: types.MessageInfo{
		MessageSource: types.MessageSource{Chat: peer, Sender: phone, IsFromMe: true,
			RecipientAlt: types.NewJID("333", types.DefaultUserServer)},
		Timestamp: time.Unix(1_750_000_000, 0),
	}}
	aliases := func() []types.JID { return []types.JID{phone} }
	result := messageIngestResult{messageKind: rpc.MessageKindContent}
	marker := primaryPhonePrivateChatState(event, result, nil, aliases)
	if marker == nil || marker.ChatID != "333@c.us" || marker.ReadThroughAt != stateTime(event.Info.Timestamp) {
		t.Fatalf("private phone marker = %#v", marker)
	}
	if primaryPhoneObservation(event, messageObservationLive, messageDecodeComplete, aliases) {
		t.Fatal("private peer gained the self-chat command flag")
	}
	event.Info.Sender.Device = 4
	if marker = primaryPhonePrivateChatState(event, result, nil, aliases); marker != nil {
		t.Fatalf("companion send advanced the read marker: %#v", marker)
	}
}

func TestGroupMessageSentPublishesCountIncludingZero(t *testing.T) {
	s := NewServer(Config{})
	_, eventsOut := s.broker.Subscribe()
	jid := types.NewJID("123", types.GroupServer)
	for _, count := range []int{2, 0} {
		s.handleWhatsmeowEvent(&events.GroupMessageSent{Chat: jid, ID: "sent-id", RecipientCount: count})
		select {
		case event := <-eventsOut:
			sent := event.GroupMessageSent
			if event.Type != "group_message_sent" || sent == nil || sent.MessageID != "sent-id" || sent.ChatID != "123@g.us" || sent.RecipientCount != count {
				t.Fatalf("unexpected send observation: %#v", event)
			}
			wire, _ := json.Marshal(sent)
			if count == 0 && !strings.Contains(string(wire), `"recipientCount":0`) {
				t.Fatalf("zero recipient total omitted: %s", wire)
			}
		default:
			t.Fatal("send observation missing")
		}
	}
}

func TestChatPresenceIsEphemeral(t *testing.T) {
	s := NewServer(Config{})
	jid := types.NewJID("987", types.HiddenUserServer)
	s.handleWhatsmeowEvent(&events.Presence{From: jid})
	if len(s.broker.backlog) != 0 {
		t.Fatal("presence must not be queued for a later subscriber")
	}
	_, out := s.broker.Subscribe()
	source := types.MessageSource{Chat: types.NewJID("123", types.GroupServer), Sender: jid, IsGroup: true}
	for _, test := range []struct {
		event any
		kind  string
	}{
		{&events.ChatPresence{MessageSource: source, State: types.ChatPresenceComposing}, "typing"},
		{&events.ChatPresence{MessageSource: source, State: types.ChatPresenceComposing, Media: types.ChatPresenceMediaAudio}, "recording"},
		{&events.ChatPresence{MessageSource: source, State: types.ChatPresencePaused}, "paused"},
		{&events.Presence{From: jid}, "online"},
		{&events.Presence{From: jid, Unavailable: true, LastSeen: time.Unix(1_750_000_000, 0)}, "offline"},
	} {
		s.handleWhatsmeowEvent(test.event)
		select {
		case received := <-out:
			presence := received.ChatPresence
			if received.Type != "chat_presence" || presence == nil || presence.Kind != test.kind || presence.Participant != "987@lid" {
				t.Fatalf("presence = %#v", received)
			}
			if test.kind == "offline" && presence.LastSeen == "" {
				t.Fatal("last seen omitted")
			}
		default:
			t.Fatalf("missing %s event", test.kind)
		}
	}
	source.IsFromMe = true
	s.handleWhatsmeowEvent(&events.ChatPresence{MessageSource: source, State: types.ChatPresenceComposing})
	if len(out) != 0 {
		t.Fatal("account's own typing leaked")
	}
}
