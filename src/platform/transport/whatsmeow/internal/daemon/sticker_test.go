package daemon

import (
	"context"
	"encoding/binary"
	"errors"
	"testing"

	"go.mau.fi/whatsmeow"
)

func riff(chunk string, payload []byte) []byte {
	body := append([]byte("WEBP"+chunk), make([]byte, 4)...)
	binary.LittleEndian.PutUint32(body[8:12], uint32(len(payload)))
	body = append(body, payload...)
	out := append([]byte("RIFF"), make([]byte, 4)...)
	binary.LittleEndian.PutUint32(out[4:8], uint32(len(body)))
	return append(out, body...)
}

func padded(payload []byte) []byte {
	return append(payload, make([]byte, 16)...)
}

func TestParseWebPInfoReadsExtendedAnimatedCanvas(t *testing.T) {
	// flags=animation, reserved, canvas 512x512 stored as size-1.
	payload := []byte{0x02, 0, 0, 0, 0xff, 0x01, 0x00, 0xff, 0x01, 0x00}
	info, err := parseWebPInfo(riff("VP8X", padded(payload)))
	if err != nil {
		t.Fatal(err)
	}
	if info != (webpInfo{Width: 512, Height: 512, Animated: true}) {
		t.Fatalf("unexpected info %+v", info)
	}
}

func TestParseWebPInfoReadsLossyAndLosslessStillImages(t *testing.T) {
	lossy := []byte{0, 0, 0, 0x9d, 0x01, 0x2a, 0x00, 0x02, 0x80, 0x01}
	info, err := parseWebPInfo(riff("VP8 ", padded(lossy)))
	if err != nil || info != (webpInfo{Width: 512, Height: 384}) {
		t.Fatalf("lossy: %+v %v", info, err)
	}
	bits := uint32(511) | uint32(255)<<14
	lossless := []byte{0x2f, 0, 0, 0, 0}
	binary.LittleEndian.PutUint32(lossless[1:5], bits)
	info, err = parseWebPInfo(riff("VP8L", padded(lossless)))
	if err != nil || info != (webpInfo{Width: 512, Height: 256}) {
		t.Fatalf("lossless: %+v %v", info, err)
	}
}

func TestParseWebPInfoRejectsNonWebP(t *testing.T) {
	for _, data := range [][]byte{nil, []byte("\x89PNG\r\n\x1a\n0000000000000000000000"), riff("ABCD", padded(nil))} {
		if _, err := parseWebPInfo(data); !errors.Is(err, errNotWebP) {
			t.Fatalf("expected errNotWebP, got %v", err)
		}
	}
}

func TestBuildStickerMessageUploadsAsImageAndFillsMetadata(t *testing.T) {
	data := riff("VP8X", padded([]byte{0x02, 0, 0, 0, 0xff, 0x01, 0x00, 0xff, 0x01, 0x00}))
	var uploadedType whatsmeow.MediaType
	message, err := buildStickerMessage(context.Background(), func(_ context.Context, _ []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		uploadedType = mediaType
		return whatsmeow.UploadResponse{URL: "https://mmg.example/s", DirectPath: "/s", FileLength: uint64(len(data))}, nil
	}, "image/webp", "", data, nil)
	if err != nil {
		t.Fatal(err)
	}
	if uploadedType != whatsmeow.MediaImage {
		t.Fatalf("expected image upload class, got %v", uploadedType)
	}
	sticker := message.GetStickerMessage()
	if sticker == nil || message.GetImageMessage() != nil {
		t.Fatalf("expected only a sticker message, got %+v", message)
	}
	if sticker.GetWidth() != 512 || sticker.GetHeight() != 512 || !sticker.GetIsAnimated() || sticker.GetMimetype() != "image/webp" {
		t.Fatalf("unexpected sticker metadata %+v", sticker)
	}
}

func TestBuildStickerMessageRejectsWrongMimeAndCaptionBeforeUpload(t *testing.T) {
	uploads := 0
	upload := func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		uploads++
		return whatsmeow.UploadResponse{}, nil
	}
	data := riff("VP8X", padded(make([]byte, 10)))
	if _, err := buildStickerMessage(context.Background(), upload, "image/png", "", data, nil); err == nil {
		t.Fatal("expected mime rejection")
	}
	if _, err := buildStickerMessage(context.Background(), upload, "image/webp", "hi", data, nil); err == nil {
		t.Fatal("expected caption rejection")
	}
	if uploads != 0 {
		t.Fatalf("rejected stickers must not upload, got %d uploads", uploads)
	}
}
