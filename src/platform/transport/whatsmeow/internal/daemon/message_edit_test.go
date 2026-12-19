package daemon

import (
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestAcceptedOwnEditPublishesArchiveMutationOnce(t *testing.T) {
	server := newMessageObservationTestServer()
	subscriber, channel := server.broker.Subscribe()
	defer server.broker.Unsubscribe(subscriber)
	target, err := parseSerializedMessageID("true_fixture@g.us_original_123@lid")
	if err != nil {
		t.Fatal(err)
	}
	edit := (&whatsmeow.Client{}).BuildEdit(target.chat, "original", &waE2E.Message{Conversation: proto.String("after edit")})
	event := acceptedMessageMutation(target, whatsmeow.SendResponse{ID: "accepted-edit", Timestamp: time.Now(), Sender: types.NewJID("456", types.DefaultUserServer)}, edit, types.EmptyJID)
	server.observeMessage(event, messageObservationAccepted)
	got := receiveBrokerEvent(t, channel)
	if got.MessageKind != rpc.MessageKindUpdate || got.NormalizedMessage == nil || got.NormalizedMessage.ID != "true_fixture@g.us_original_123@lid" || got.NormalizedMessage.Body != "after edit" {
		t.Fatalf("accepted edit projection = %#v", got)
	}
	if got.NormalizedMessage.Archive == nil || got.NormalizedMessage.Archive.Mutation == nil || got.NormalizedMessage.Archive.Mutation.Kind != "edit" {
		t.Fatalf("missing archive edit metadata: %#v", got.NormalizedMessage.Archive)
	}
	server.handleWhatsmeowEvent(event)
	assertNoBrokerEvent(t, channel)
}
