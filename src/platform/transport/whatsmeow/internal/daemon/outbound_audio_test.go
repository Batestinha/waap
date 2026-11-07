package daemon

import (
	"context"
	"go.mau.fi/whatsmeow"
	"testing"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

func TestOutboundAudioUsesNativeAudioAndVoiceFlag(t *testing.T) {
	for _, voice := range []bool{false, true} {
		uploads := 0
		message, err := buildAudioMessage(context.Background(), func(_ context.Context, data []byte, kind whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
			uploads++
			if kind != whatsmeow.MediaAudio {
				t.Fatal("audio must not upload as a document")
			}
			return whatsmeow.UploadResponse{URL: "https://example.test/audio", FileLength: uint64(len(data))}, nil
		}, rpc.SendMediaRequest{MimeType: "audio/ogg", Voice: voice}, []byte("test"), nil)
		if err != nil {
			t.Fatal(err)
		}
		if uploads != 1 || message.GetAudioMessage() == nil || message.GetAudioMessage().GetPTT() != voice || message.GetDocumentMessage() != nil {
			t.Fatalf("incorrect native audio: %v", message)
		}
	}
}
func TestVoiceRejectsWrongFormatBeforeUpload(t *testing.T) {
	_, err := buildAudioMessage(context.Background(), func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		t.Fatal("invalid voice format must not upload")
		return whatsmeow.UploadResponse{}, nil
	}, rpc.SendMediaRequest{MimeType: "audio/mpeg", Voice: true}, []byte("test"), nil)
	if err == nil {
		t.Fatal("expected format error")
	}
}
