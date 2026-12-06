package daemon

import (
	"context"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

type memorySentImages struct {
	pollRegistry
	images map[string][]byte
}

func (m *memorySentImages) SaveSentImage(_ context.Context, accountID, _ string, stanzaID string, image []byte) error {
	if _, kept := m.images[accountID+"|"+stanzaID]; !kept {
		m.images[accountID+"|"+stanzaID] = image
	}
	return nil
}

func (m *memorySentImages) ReadSentImage(_ context.Context, accountID, stanzaID string) ([]byte, bool, error) {
	image, found := m.images[accountID+"|"+stanzaID]
	return image, found, nil
}

func sentImageServer() (*Server, *memorySentImages) {
	store := &memorySentImages{images: map[string][]byte{}}
	server := &Server{}
	server.polls = store
	server.pollAccountID = "351999000101@c.us"
	return server, store
}

func TestCarouselCardImageKeepsOnlyTheMediaReference(t *testing.T) {
	image := &waE2E.ImageMessage{DirectPath: proto.String("/v/t62/x"), MediaKey: []byte("key"), Mimetype: proto.String("image/jpeg"),
		Caption: proto.String("Sintra"), ContextInfo: &waE2E.ContextInfo{StanzaID: proto.String("quoted")}}
	card := carouselCardImage(&waE2E.Message{EphemeralMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: image}}})
	if card == nil || card.GetDirectPath() != "/v/t62/x" || card.Caption != nil || card.ContextInfo != nil || image.GetCaption() != "Sintra" {
		t.Fatalf("card = %+v", card)
	}
	for name, unusable := range map[string]*waE2E.ImageMessage{
		"view once": {DirectPath: proto.String("/v/t62/x"), MediaKey: []byte("key"), ViewOnce: proto.Bool(true)},
		"no path":   {MediaKey: []byte("key")},
		"no key":    {DirectPath: proto.String("/v/t62/x")},
		"not image": nil,
	} {
		if card := carouselCardImage(&waE2E.Message{ImageMessage: unusable}); card != nil {
			t.Fatalf("%s must not head a card: %+v", name, card)
		}
	}
}

// The journal never holds the account's own media sends and is empty after a restart: a staged image the bot
// sent must still head a carousel card.
func TestCarouselImagesReuseImagesThisAccountSent(t *testing.T) {
	server, store := sentImageServer()
	ctx := context.Background()
	chat := types.NewJID("351900000001", types.DefaultUserServer)
	sent := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{DirectPath: proto.String("/v/t62/x"), MediaKey: []byte("key"),
		Mimetype: proto.String("image/jpeg"), Caption: proto.String("Sintra")}}
	server.observeSentImage(ctx, nil, chat, "3EB0SENT", sent)
	server.observeSentImage(ctx, nil, chat, "3EB0ONCE", &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		DirectPath: proto.String("/v/t62/y"), MediaKey: []byte("key"), ViewOnce: proto.Bool(true)}})
	server.observeSentImage(ctx, nil, chat, "3EB0TEXT", &waE2E.Message{Conversation: proto.String("hello")})
	if len(store.images) != 1 {
		t.Fatalf("only the usable image must be kept: %d", len(store.images))
	}

	restarted := &Server{}
	restarted.polls = store
	restarted.pollAccountID = server.pollAccountID
	card, err := restarted.carouselImage(ctx, nil, chat, "true_351900000001@c.us_3EB0SENT")
	if err != nil || card.GetDirectPath() != "/v/t62/x" || card.Caption != nil || sent.GetImageMessage().GetCaption() != "Sintra" {
		t.Fatalf("card = %+v, %v", card, err)
	}
	for _, missing := range []string{"true_351900000001@c.us_3EB0ONCE", "true_351900000001@c.us_UNKNOWN", "false_351900000001@c.us_3EB0SENT"} {
		if _, err := restarted.carouselImage(ctx, nil, chat, missing); err == nil {
			t.Fatalf("%s must not head a card", missing)
		}
	}
}
