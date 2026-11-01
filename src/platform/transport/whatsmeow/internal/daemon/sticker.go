package daemon

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

const stickerMimeType = "image/webp"

// webpInfo is the subset of WebP container metadata WhatsApp clients use to
// lay out a sticker bubble before the media is downloaded.
type webpInfo struct {
	Width    uint32
	Height   uint32
	Animated bool
}

var errNotWebP = errors.New("sticker data is not a WebP image")

// parseWebPInfo reads canvas dimensions and the animation flag from the RIFF
// header without decoding pixels. It accepts the three WebP bitstream forms:
// extended (VP8X), lossy (VP8 ) and lossless (VP8L).
func parseWebPInfo(data []byte) (webpInfo, error) {
	if len(data) < 30 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return webpInfo{}, errNotWebP
	}
	chunk := string(data[12:16])
	payload := data[20:]
	switch chunk {
	case "VP8X":
		if len(payload) < 10 {
			return webpInfo{}, errNotWebP
		}
		return webpInfo{
			Animated: payload[0]&0x02 != 0,
			Width:    uint24(payload[4:7]) + 1,
			Height:   uint24(payload[7:10]) + 1,
		}, nil
	case "VP8 ":
		// Frame tag (3 bytes) + start code 9d 01 2a + 14-bit width/height.
		if len(payload) < 10 || payload[3] != 0x9d || payload[4] != 0x01 || payload[5] != 0x2a {
			return webpInfo{}, errNotWebP
		}
		return webpInfo{
			Width:  uint32(binary.LittleEndian.Uint16(payload[6:8]) & 0x3fff),
			Height: uint32(binary.LittleEndian.Uint16(payload[8:10]) & 0x3fff),
		}, nil
	case "VP8L":
		if len(payload) < 5 || payload[0] != 0x2f {
			return webpInfo{}, errNotWebP
		}
		bits := binary.LittleEndian.Uint32(payload[1:5])
		return webpInfo{
			Width:  bits&0x3fff + 1,
			Height: (bits>>14)&0x3fff + 1,
		}, nil
	default:
		return webpInfo{}, errNotWebP
	}
}

func uint24(b []byte) uint32 {
	return uint32(b[0]) | uint32(b[1])<<8 | uint32(b[2])<<16
}

type mediaUploader func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error)

func buildStickerMessage(ctx context.Context, upload mediaUploader, mimeType string, caption string, data []byte, contextInfo *waE2E.ContextInfo) (*waE2E.Message, error) {
	if mimeType != stickerMimeType {
		return nil, fmt.Errorf("stickers must be %s, got %q", stickerMimeType, mimeType)
	}
	if caption != "" {
		return nil, errors.New("stickers cannot carry a caption")
	}
	info, err := parseWebPInfo(data)
	if err != nil {
		return nil, err
	}
	uploaded, err := upload(ctx, data, whatsmeow.MediaImage)
	if err != nil {
		return nil, err
	}
	return &waE2E.Message{StickerMessage: &waE2E.StickerMessage{
		URL:               proto.String(uploaded.URL),
		Mimetype:          proto.String(stickerMimeType),
		FileSHA256:        uploaded.FileSHA256,
		FileEncSHA256:     uploaded.FileEncSHA256,
		MediaKey:          uploaded.MediaKey,
		FileLength:        proto.Uint64(uploaded.FileLength),
		DirectPath:        proto.String(uploaded.DirectPath),
		MediaKeyTimestamp: proto.Int64(time.Now().Unix()),
		Width:             proto.Uint32(info.Width),
		Height:            proto.Uint32(info.Height),
		IsAnimated:        proto.Bool(info.Animated),
		ContextInfo:       contextInfo,
	}}, nil
}
