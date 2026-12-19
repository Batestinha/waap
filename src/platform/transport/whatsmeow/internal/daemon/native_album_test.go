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

func TestAlbumCaptionNormalizesForOwnArchive(t *testing.T) {
	chat := types.NewJID("123", types.GroupServer)
	request := rpc.SendMediaRequest{Caption: "Hi @123", MentionedWIDs: []string{"123@lid"}, MentionAll: true}
	contextInfo, err := albumCaptionContext(chat, request)
	if err != nil || contextInfo.GetNonJIDMentions() != 1 {
		t.Fatalf("invalid caption context: %v, %v", contextInfo, err)
	}
	raw := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Caption: proto.String(request.Caption), ContextInfo: contextInfo, Mimetype: proto.String("image/jpeg"),
	}}
	event := acceptedAlbumPart(chat, whatsmeow.SendResponse{ID: "part", Timestamp: time.Unix(1760000000, 0)}, raw, "456@lid")
	message := normalizeMessage(event, false, "456@lid", []string{"456@lid"})
	if !message.FromMe || message.Body != request.Caption || len(message.Mentions) != 1 || message.Mentions[0].WID != "123@lid" {
		t.Fatalf("unexpected own album member: %#v", message)
	}
	if _, err := albumCaptionContext(types.NewJID("456", types.HiddenUserServer), request); err == nil {
		t.Fatal("allowed all-members mention in a direct conversation")
	}
	if info, err := albumCaptionContext(chat, rpc.SendMediaRequest{}); info != nil || err != nil {
		t.Fatalf("captionless album member gained context: %v, %v", info, err)
	}
}
