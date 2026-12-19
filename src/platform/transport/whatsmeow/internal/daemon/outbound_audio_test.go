package daemon

import (
	"context"
	"encoding/binary"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"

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

func TestOggOpusSeconds(t *testing.T) {
	stream := oggOpusTestStream(0, 96000)
	corrupt := append([]byte(nil), stream...)
	corrupt[len(corrupt)-1] ^= 1
	for _, test := range []struct {
		name string
		data []byte
		want uint32
	}{
		{"normal", stream, 2},
		{"pre-skip", oggOpusTestStream(312, 120100), 2},
		{"round up", oggOpusTestStream(0, 120100), 3},
		{"minimum", oggOpusTestStream(312, 960), 1},
		{"before pre-skip", oggOpusTestStream(312, 300), 0},
		{"truncated payload", stream[:len(stream)-1], 0},
		{"truncated lacing", stream[:len(stream)-4], 0},
		{"corrupt page", corrupt, 0},
		{"not Ogg", []byte("not an Ogg stream"), 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, ok := oggOpusSeconds(test.data)
			if got != test.want || ok != (test.want != 0) {
				t.Fatalf("oggOpusSeconds = %d, %t, want %d", got, ok, test.want)
			}
		})
	}
}

func TestOutboundAudioViewOnce(t *testing.T) {
	upload := func(_ context.Context, data []byte, kind whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		if kind != whatsmeow.MediaAudio {
			t.Fatalf("unexpected media type %s", kind)
		}
		return whatsmeow.UploadResponse{URL: "https://example.test/audio", FileLength: uint64(len(data))}, nil
	}
	data := oggOpusTestStream(312, 96312)
	quote := &waE2E.ContextInfo{StanzaID: proto.String("quote")}
	for _, test := range []struct {
		name            string
		voice, viewOnce bool
		data            []byte
		seconds         uint32
	}{
		{"voice", true, false, data, 2},
		{"view once", true, true, data, 2},
		{"truncated voice", true, true, data[:len(data)-1], 0},
		{"plain audio", false, false, data, 0},
		{"plain audio ignores view once", false, true, data, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			message, err := buildAudioMessage(context.Background(), upload,
				rpc.SendMediaRequest{MimeType: "audio/ogg", Voice: test.voice, ViewOnce: test.viewOnce}, test.data, quote)
			if err != nil {
				t.Fatal(err)
			}
			wantViewOnce := test.voice && test.viewOnce
			privacy, _ := messageDeliveryPrivacy(message, 0)
			if privacy != wantViewOnce || (message.GetViewOnceMessageV2Extension() != nil) != wantViewOnce {
				t.Fatalf("wrong view-once wrapper or privacy: %v", message)
			}
			event := (&events.Message{RawMessage: message}).UnwrapRaw()
			audio := event.Message.GetAudioMessage()
			if event.IsViewOnceV2Extension != wantViewOnce || audio == nil || audio.GetPTT() != test.voice ||
				audio.GetViewOnce() != wantViewOnce || (audio.ViewOnce != nil) != wantViewOnce ||
				audio.GetSeconds() != test.seconds || (audio.Seconds != nil) != (test.seconds != 0) ||
				audio.GetContextInfo() != quote || audio.Waveform != nil {
				t.Fatalf("incorrect audio metadata: %v", audio)
			}
		})
	}
}

func oggOpusTestStream(preSkip uint16, granule uint64) []byte {
	head := []byte{'O', 'p', 'u', 's', 'H', 'e', 'a', 'd', 1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0}
	binary.LittleEndian.PutUint16(head[10:12], preSkip)
	tags := append([]byte("OpusTags"), make([]byte, 8)...)
	stream := oggTestPage(0, 2, 0, head)
	stream = append(stream, oggTestPage(1, 0, 0, tags)...)
	return append(stream, oggTestPage(2, 4, granule, []byte{0xf8, 0xff, 0xfe})...)
}

func oggTestPage(sequence uint32, flags byte, granule uint64, payload []byte) []byte {
	page := make([]byte, 28+len(payload))
	copy(page, "OggS")
	page[5] = flags
	binary.LittleEndian.PutUint64(page[6:14], granule)
	binary.LittleEndian.PutUint32(page[14:18], 1)
	binary.LittleEndian.PutUint32(page[18:22], sequence)
	page[26] = 1
	page[27] = byte(len(payload))
	copy(page[28:], payload)
	binary.LittleEndian.PutUint32(page[22:26], oggPageChecksum(page))
	return page
}
