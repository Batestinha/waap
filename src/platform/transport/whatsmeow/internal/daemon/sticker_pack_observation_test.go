package daemon

import (
	"encoding/json"
	"strings"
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
	if got == nil || got.ID != server.outboundSendResponse(chat, response).MessageID || !got.FromMe || got.Body != "" || got.Type != "sticker_pack" || !got.HasMedia || got.Payload == nil || got.Payload.StickerPack == nil || got.Payload.StickerPack.Name != "Fixture pack" {
		t.Fatalf("pack archive observation = %#v", got)
	}
	encoded, err := json.Marshal(got.Payload)
	if err != nil || strings.Contains(string(encoded), "private-media-key") {
		t.Fatalf("pack payload leaked the media key: %s", encoded)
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
	if got == nil || got.Body != "" || got.Type != "sticker_pack" || got.FromMe || !got.HasMedia || got.Payload == nil || got.Payload.StickerPack == nil || got.Payload.StickerPack.Name != "Received fixture pack" {
		t.Fatalf("incoming pack = %#v", got)
	}
}
