package daemon

import (
	"encoding/json"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestNormalizedMessageReportsViewOnceAndDisappearing(t *testing.T) {
	photo := func() *waE2E.ImageMessage { return &waE2E.ImageMessage{Mimetype: proto.String("image/jpeg")} }
	unwrappedViewOnce := groupObservationEvent("unwrapped", "media", &waE2E.Message{ImageMessage: photo()})
	unwrappedViewOnce.IsViewOnce = true
	unwrappedDisappearing := groupObservationEvent("unwrapped-ephemeral", "text", &waE2E.Message{Conversation: proto.String("soon gone")})
	unwrappedDisappearing.IsEphemeral = true
	cases := []struct {
		name         string
		event        *events.Message
		viewOnce     bool
		disappearing bool
	}{
		{"ordinary text", groupObservationEvent("text", "text", &waE2E.Message{Conversation: proto.String("hello")}), false, false},
		{"ordinary photo", groupObservationEvent("photo", "media", &waE2E.Message{ImageMessage: photo()}), false, false},
		{"view-once wrapper", groupObservationEvent("wrapped", "media", &waE2E.Message{
			ViewOnceMessageV2: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: photo()}},
		}), true, false},
		{"view-once media flag", groupObservationEvent("flag", "media", &waE2E.Message{
			VideoMessage: &waE2E.VideoMessage{ViewOnce: proto.Bool(true)},
		}), true, false},
		{"unwrapped view-once", unwrappedViewOnce, true, false},
		{"disappearing wrapper", groupObservationEvent("ephemeral", "text", &waE2E.Message{
			EphemeralMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{Conversation: proto.String("soon gone")}},
		}), false, true},
		{"disappearing expiration", groupObservationEvent("expiring", "text", &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("soon gone"), ContextInfo: &waE2E.ContextInfo{Expiration: proto.Uint32(604800)}},
		}), false, true},
		{"unwrapped disappearing", unwrappedDisappearing, false, true},
	}
	for _, c := range cases {
		privacy := normalizeMessage(c.event, false, "", nil).Privacy
		if privacy == nil || privacy.ViewOnce != c.viewOnce || privacy.Disappearing != c.disappearing {
			t.Fatalf("%s: privacy = %#v, want viewOnce=%v disappearing=%v", c.name, privacy, c.viewOnce, c.disappearing)
		}
	}
	// The host treats a missing field as "not recorded", so ordinary messages must still say false explicitly.
	encoded, err := json.Marshal(normalizeMessage(cases[0].event, false, "", nil).Privacy)
	if err != nil || string(encoded) != `{"viewOnce":false,"disappearing":false}` {
		t.Fatalf("privacy JSON = %s, %v", encoded, err)
	}
}
