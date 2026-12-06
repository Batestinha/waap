package daemon

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestPrimaryFetchRequestNamesEachMessage(t *testing.T) {
	private := types.NewJID("351900000001", types.DefaultUserServer)
	group := types.NewJID("120363000000000001", types.GroupServer)
	member := types.NewJID("351900000002", types.DefaultUserServer)
	request := primaryFetchRequest([]parsedSerializedMessageID{
		{fromMe: true, chat: private, stanzaID: "3EB0MINE"},
		{fromMe: false, chat: private, stanzaID: "3EB0THEIRS"},
		{fromMe: false, chat: group, stanzaID: "3EB0GROUP", sender: member},
	}).GetProtocolMessage()
	if request.GetType() != waE2E.ProtocolMessage_PEER_DATA_OPERATION_REQUEST_MESSAGE ||
		request.GetPeerDataOperationRequestMessage().GetPeerDataOperationRequestType() != waE2E.PeerDataOperationRequestType_PLACEHOLDER_MESSAGE_RESEND {
		t.Fatalf("request = %+v", request)
	}
	keys := request.GetPeerDataOperationRequestMessage().GetPlaceholderMessageResendRequest()
	if len(keys) != 3 {
		t.Fatalf("keys = %d", len(keys))
	}
	mine, theirs, inGroup := keys[0].GetMessageKey(), keys[1].GetMessageKey(), keys[2].GetMessageKey()
	if !mine.GetFromMe() || mine.GetID() != "3EB0MINE" || mine.GetRemoteJID() != private.String() || mine.Participant != nil {
		t.Fatalf("own message key = %+v", mine)
	}
	if theirs.GetFromMe() || theirs.Participant != nil {
		t.Fatalf("received private key = %+v", theirs)
	}
	if inGroup.GetFromMe() || inGroup.GetParticipant() != member.String() || inGroup.GetRemoteJID() != group.String() {
		t.Fatalf("group key = %+v", inGroup)
	}
}

// The primary device answers with the message, which whatsmeow dispatches like any message with
// UnavailableRequestID set. Here the fake answers the way the client would, through the same observer.
func TestCarouselAndForwardUseCopiesFromThePrimaryDevice(t *testing.T) {
	server := &Server{}
	chat := types.NewJID("351900000001", types.DefaultUserServer)
	image := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{DirectPath: proto.String("/v/t62/old"), MediaKey: []byte("key"),
		Mimetype: proto.String("image/jpeg")}}
	var requests atomic.Int32
	server.primaryFetch.send = func(_ context.Context, message *waE2E.Message) error {
		requests.Add(1)
		for _, item := range message.GetProtocolMessage().GetPeerDataOperationRequestMessage().GetPlaceholderMessageResendRequest() {
			key := item.GetMessageKey()
			if key.GetID() == "3EB0GONE" {
				continue // the primary device no longer has it
			}
			go server.observeWhatsAppMessage(&events.Message{
				Info: types.MessageInfo{ID: types.MessageID(key.GetID()), MessageSource: types.MessageSource{
					Chat: chat, IsFromMe: key.GetFromMe()}, Timestamp: time.Now()},
				Message:              image,
				UnavailableRequestID: "3EB0REQUEST",
			})
		}
		return nil
	}
	ctx := context.Background()

	card, err := server.carouselImage(ctx, nil, chat, "false_351900000001@c.us_3EB0BEFORE")
	if err != nil || card.GetDirectPath() != "/v/t62/old" {
		t.Fatalf("card = %+v, %v", card, err)
	}
	if _, err := server.carouselImage(ctx, nil, chat, "false_351900000001@c.us_3EB0BEFORE"); err != nil || requests.Load() != 1 {
		t.Fatalf("a recent copy is reused without asking again: %v, %d requests", err, requests.Load())
	}
	if len(server.messages) != 0 {
		t.Fatalf("a resent copy must not enter the journal as a new message: %+v", server.messages)
	}
	// Several cards: one request for all the missing images.
	server.prefetchCarouselImages(ctx, nil, chat, []string{"true_351900000001@c.us_3EB0A", "true_351900000001@c.us_3EB0B",
		"false_351900000001@c.us_3EB0BEFORE"})
	if requests.Load() != 2 || server.heldMessage(parsedSerializedMessageID{stanzaID: "3EB0B", chat: chat, fromMe: true}) == nil {
		t.Fatalf("prefetch: %d requests", requests.Load())
	}

	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err := server.carouselImage(short, nil, chat, "false_351900000001@c.us_3EB0GONE"); err == nil {
		t.Fatal("a message the primary device does not return cannot head a card")
	}
	server.primaryFetch.mu.Lock()
	pending := len(server.primaryFetch.pending)
	server.primaryFetch.mu.Unlock()
	if pending != 0 {
		t.Fatalf("finished fetches must not stay pending: %d", pending)
	}
}

func TestOnlyRequestedCopiesAreTakenFromTheObservation(t *testing.T) {
	server := &Server{}
	chat := types.NewJID("351900000001", types.DefaultUserServer)
	resent := &events.Message{Info: types.MessageInfo{ID: "3EB0ENRICH", MessageSource: types.MessageSource{Chat: chat}},
		Message: &waE2E.Message{Conversation: proto.String("hello")}, UnavailableRequestID: "3EB0OTHER"}
	if server.takePrimaryFetch(resent) {
		t.Fatal("a resend this session did not ask for (message enrichment) is an ordinary observation")
	}
	if server.takePrimaryFetch(&events.Message{Info: resent.Info, Message: resent.Message}) {
		t.Fatal("a live message is an ordinary observation")
	}
}
