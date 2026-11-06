package daemon

import (
	"context"
	"fmt"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
	"strings"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func buildAudioMessage(ctx context.Context, upload func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error), request rpc.SendMediaRequest, data []byte, contextInfo *waE2E.ContextInfo) (*waE2E.Message, error) {
	if !strings.HasPrefix(request.MimeType, "audio/") {
		return nil, fmt.Errorf("audio MIME type required")
	}
	if request.Voice && request.MimeType != "audio/ogg" {
		return nil, fmt.Errorf("voice notes require OGG/Opus audio")
	}
	stored, err := upload(ctx, data, whatsmeow.MediaAudio)
	if err != nil {
		return nil, err
	}
	return &waE2E.Message{AudioMessage: &waE2E.AudioMessage{
		URL: proto.String(stored.URL), Mimetype: proto.String(request.MimeType),
		PTT: proto.Bool(request.Voice), ContextInfo: contextInfo, FileSHA256: stored.FileSHA256,
		FileLength: proto.Uint64(stored.FileLength), MediaKey: stored.MediaKey,
		FileEncSHA256: stored.FileEncSHA256, DirectPath: proto.String(stored.DirectPath),
	}}, nil
}
