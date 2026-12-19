package daemon

import (
	"bytes"
	"image"
	"image/jpeg"
	"testing"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestArchiveCapturesForwardingAndTheInlineLinkPreview(t *testing.T) {
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewRGBA(image.Rect(0, 0, 4, 4)), nil); err != nil {
		t.Fatal(err)
	}
	thumbnail := encoded.Bytes()
	original := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{
		Text: proto.String("Link https://example.test/"), MatchedText: proto.String("https://example.test/"),
		Title: proto.String("Article"), Description: proto.String("Summary"), JPEGThumbnail: thumbnail,
		ContextInfo: &waE2E.ContextInfo{IsForwarded: proto.Bool(true), ForwardingScore: proto.Uint32(3)},
	}}
	forward, err := forwardableMessage(original)
	if err != nil {
		t.Fatal(err)
	}
	for i, message := range []*waE2E.Message{original, forward} {
		projected := normalizeMessage(&events.Message{Message: message}, false, "", nil).ArchiveContent
		if projected == nil || projected.Forwarded == nil || !*projected.Forwarded || *projected.ForwardingScore != uint32(3+i) {
			t.Fatalf("forward metadata: %+v", projected)
		}
		preview := projected.LinkPreview
		if preview == nil || preview.URL != "https://example.test/" || preview.Title != "Article" ||
			preview.Description != "Summary" || !bytes.Equal(preview.ThumbnailJPEG, thumbnail) {
			t.Fatalf("preview: %+v", preview)
		}
	}
	original.ExtendedTextMessage.JPEGThumbnail = append(thumbnail, make([]byte, maxLinkPreviewJPEGBytes)...)
	if preview := archivedLinkPreview(original); preview == nil || len(preview.ThumbnailJPEG) != 0 {
		t.Fatalf("oversized image replaced the card: %+v", preview)
	}
	original.ExtendedTextMessage.MatchedText = proto.String("javascript:alert(1)")
	if preview := archivedLinkPreview(original); preview != nil {
		t.Fatalf("invalid preview URL accepted: %+v", preview)
	}
}
