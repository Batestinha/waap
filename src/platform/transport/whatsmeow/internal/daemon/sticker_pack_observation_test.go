package daemon

import (
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

func TestAcceptedStickerPackHasOneCanonicalArchiveObservation(t *testing.T) {
	server := newMessageObservationTestServer()
	id, stream := server.broker.Subscribe()
	defer server.broker.Unsubscribe(id)
	chat := types.NewJID("fixture", types.GroupServer)
	response := whatsmeow.SendResponse{ID: "PACK", Sender: types.NewJID("fixture-sender", types.HiddenUserServer), Timestamp: time.Now()}
	message := &waE2E.Message{StickerPackMessage: &waE2E.StickerPackMessage{Name: proto.String("Fixture pack"), MediaKey: []byte("private-media-key")}}
	server.observeAcceptedStickerPack(chat, response, message)
	event := receiveBrokerEvent(t, stream)
	got := event.NormalizedMessage
	if got == nil || got.ID != server.outboundSendResponse(chat, response).MessageID || !got.FromMe || got.Body != "Fixture pack" || got.Type != "sticker_pack" || got.HasMedia {
		t.Fatalf("pack archive observation = %#v", got)
	}
	if len(server.messages[chat.String()]) != 1 {
		t.Fatal("accepted pack was not retained for archive replay and message actions")
	}
	server.observeAcceptedStickerPack(chat, response, message)
	assertNoBrokerEvent(t, stream)
}

func TestIncomingStickerPackIsDecodedForArchive(t *testing.T) {
	server := newMessageObservationTestServer()
	id, stream := server.broker.Subscribe()
	defer server.broker.Unsubscribe(id)
	server.handleWhatsmeowEvent(groupObservationEvent("incoming-pack", "sticker_pack", &waE2E.Message{
		StickerPackMessage: &waE2E.StickerPackMessage{Name: proto.String("Received fixture pack")},
	}))
	got := receiveBrokerEvent(t, stream).NormalizedMessage
	if got == nil || got.Body != "Received fixture pack" || got.Type != "sticker_pack" || got.FromMe {
		t.Fatalf("incoming pack = %#v", got)
	}
}
