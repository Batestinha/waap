package daemon

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"image/jpeg"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "stickerpack", name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func packInput(t *testing.T, names ...string) stickerPackInput {
	input := stickerPackInput{PackID: "pack-1", Name: "Sticker Thief", Publisher: "Topo & Maré"}
	for _, name := range names {
		input.Stickers = append(input.Stickers, stickerPackSticker{Data: fixture(t, name)})
	}
	return input
}

func TestStickerPackArchiveLayout(t *testing.T) {
	input := packInput(t, "still-lossy-alpha.webp", "animated.webp", "still-lossy-alpha.webp")
	archive, err := buildStickerPackArchive(input)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archive.Zip), int64(len(archive.Zip)))
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(input.Stickers[0].Data)
	firstName := strings.ReplaceAll(base64.StdEncoding.EncodeToString(digest[:]), "/", "-") + ".webp"
	var names []string
	for _, file := range reader.File {
		names = append(names, file.Name)
		if file.Method != zip.Store {
			t.Fatalf("%s: expected store-only entries", file.Name)
		}
		// Android's ZipInputStream rejects stored entries with a data descriptor.
		if file.Flags&0x8 != 0 || file.CRC32 == 0 {
			t.Fatalf("%s: stored entries need CRC and sizes in the header, flags=%#x", file.Name, file.Flags)
		}
	}
	if len(names) != 3 || names[0] != "pack-1.webp" || names[1] != firstName {
		t.Fatalf("unexpected zip entries %v", names)
	}
	if archive.TrayIconFileName != "pack-1.webp" || len(archive.Stickers) != 3 {
		t.Fatalf("unexpected archive %+v", archive)
	}
	if archive.Stickers[0].GetFileName() != firstName || archive.Stickers[2].GetFileName() != firstName {
		t.Fatal("duplicate stickers must reference the same entry")
	}
	if archive.Stickers[0].GetIsAnimated() || !archive.Stickers[1].GetIsAnimated() || archive.Stickers[1].GetMimetype() != "image/webp" {
		t.Fatalf("unexpected sticker metadata %+v", archive.Stickers)
	}
	// The local headers themselves (what streaming readers see) carry the sizes.
	if flags := binary.LittleEndian.Uint16(archive.Zip[6:8]); flags != 0 {
		t.Fatalf("first local header flags %#x, want 0", flags)
	}
	if size := binary.LittleEndian.Uint32(archive.Zip[18:22]); int(size) != len(input.Stickers[0].Data) {
		t.Fatalf("first local header size %d, want %d", size, len(input.Stickers[0].Data))
	}
	again, _ := buildStickerPackArchive(input)
	if !bytes.Equal(archive.Zip, again.Zip) {
		t.Fatal("archive must be reproducible")
	}
}

func TestStickerPackArchiveRejectsInvalidInput(t *testing.T) {
	cases := map[string]stickerPackInput{
		"empty":    {PackID: "p", Name: "n"},
		"no name":  packInput(t, "still-lossless.webp"),
		"bad id":   packInput(t, "still-lossless.webp"),
		"not webp": {PackID: "p", Name: "n", Stickers: []stickerPackSticker{{Data: []byte("\x89PNG\r\n\x1a\n0000000000000000000000000000")}}},
	}
	noName := cases["no name"]
	noName.Name = " "
	cases["no name"] = noName
	badID := cases["bad id"]
	badID.PackID = "../escape"
	cases["bad id"] = badID
	tooMany := packInput(t)
	for i := 0; i <= maxStickerPackStickers; i++ {
		tooMany.Stickers = append(tooMany.Stickers, stickerPackSticker{Data: fixture(t, "still-lossless.webp")})
	}
	cases["too many"] = tooMany
	for name, input := range cases {
		if _, err := buildStickerPackArchive(input); err == nil {
			t.Fatalf("%s: expected an error", name)
		}
	}
}

func TestStickerPackThumbnailDecodesStillAndAnimatedStickers(t *testing.T) {
	for _, name := range []string{"still-lossy-alpha.webp", "still-lossless.webp", "still-wide.webp", "animated.webp"} {
		if _, err := decodeStickerFrame(fixture(t, name)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	for count := 1; count <= 5; count++ {
		var stickers [][]byte
		for i := 0; i < count; i++ {
			stickers = append(stickers, fixture(t, []string{"still-lossy-alpha.webp", "animated.webp", "still-lossless.webp", "still-wide.webp", "still-lossless.webp"}[i]))
		}
		data, err := stickerPackThumbnail(stickers)
		if err != nil {
			t.Fatal(err)
		}
		img, err := jpeg.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if img.Bounds().Dx() != 252 || img.Bounds().Dy() != 252 {
			t.Fatalf("thumbnail must be 252x252, got %v", img.Bounds())
		}
		// The top-left cell is not plain white when a sticker is drawn there.
		r, g, b, _ := img.At(40, 140).RGBA()
		if count == 2 && r > 0xf000 && g > 0xf000 && b > 0xf000 {
			t.Fatalf("expected a sticker in the left cell for %d stickers", count)
		}
	}
}

func TestBuildStickerPackMessageSharesOneMediaKey(t *testing.T) {
	var uploads []whatsmeow.MediaType
	key := bytes.Repeat([]byte{7}, 32)
	message, err := buildStickerPackMessage(context.Background(),
		func(_ context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
			uploads = append(uploads, mediaType)
			return whatsmeow.UploadResponse{MediaKey: key, DirectPath: "/pack", FileLength: uint64(len(data)), FileSHA256: []byte("zip")}, nil
		},
		func(_ context.Context, data []byte, mediaType whatsmeow.MediaType, mediaKey []byte) (whatsmeow.UploadResponse, error) {
			uploads = append(uploads, mediaType)
			if !bytes.Equal(mediaKey, key) {
				t.Fatal("thumbnail must use the pack media key")
			}
			if _, err := jpeg.Decode(bytes.NewReader(data)); err != nil {
				t.Fatalf("thumbnail must be a JPEG: %v", err)
			}
			return whatsmeow.UploadResponse{MediaKey: mediaKey, DirectPath: "/thumb", FileSHA256: []byte("thumb")}, nil
		},
		packInput(t, "still-lossy-alpha.webp", "still-lossless.webp", "animated.webp"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(uploads) != 2 || uploads[0] != whatsmeow.MediaStickerPack || uploads[1] != whatsmeow.MediaStickerPackThumbnail {
		t.Fatalf("unexpected uploads %v", uploads)
	}
	pack := message.GetStickerPackMessage()
	if pack == nil {
		t.Fatal("expected a sticker pack message")
	}
	if pack.GetStickerPackID() != "pack-1" || pack.GetName() != "Sticker Thief" || pack.GetPublisher() != "Topo & Maré" ||
		pack.GetDirectPath() != "/pack" || pack.GetThumbnailDirectPath() != "/thumb" || !bytes.Equal(pack.GetMediaKey(), key) ||
		pack.GetTrayIconFileName() != "pack-1.webp" || len(pack.GetStickers()) != 3 || pack.GetStickerPackSize() != pack.GetFileLength() ||
		pack.GetThumbnailWidth() != 252 || pack.GetThumbnailHeight() != 252 ||
		pack.GetStickerPackOrigin() != waE2E.StickerPackMessage_USER_CREATED || pack.StickerPackOrigin == nil ||
		pack.GetImageDataHash() == "" || pack.GetStickers()[0].GetEmojis()[0] != "🙂" {
		t.Fatalf("unexpected sticker pack message %+v", pack)
	}
}

func TestStickerPackThumbnailMediaTypeIsRegistered(t *testing.T) {
	if whatsmeow.MediaStickerPackThumbnail != "WhatsApp Sticker Pack Thumbnail Keys" {
		t.Fatal("unexpected thumbnail key label")
	}
}
