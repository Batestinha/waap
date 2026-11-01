package daemon

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	xdraw "golang.org/x/image/draw"
	"golang.org/x/image/webp"
	"google.golang.org/protobuf/proto"
)

// Sticker packs follow the user-created pack layout used by working bot
// implementations (Baileys forks, KnightBot, the wwebjs sticker-pack proposal):
// a store-only zip of WebP stickers named base64(sha256).webp with "/" replaced
// by "-", plus a tray icon, uploaded as "sticker-pack", and a JPEG chat-card
// thumbnail uploaded as "thumbnail-sticker-pack" with the same media key. The
// message must declare StickerPackOrigin USER_CREATED: an unset origin reads as
// FIRST_PARTY, and phones then look the stickers up in WhatsApp's own sticker
// store and show blank tiles.
const (
	// WhatsApp's user-created pack limit (whatsapp-rust and KnightBot also use 60).
	maxStickerPackStickers = 60
	// 60 animated stickers at WhatsApp's 500 KB pack limit, with headroom.
	maxStickerPackInputBytes = 40 << 20
	stickerPackThumbnailSize = 252
	stickerPackThumbCell     = 108
	stickerPackThumbPadding  = 12
	defaultStickerEmoji      = "🙂"
)

// stickerPackFileName names a sticker the way WhatsApp's user-created packs do.
func stickerPackFileName(data []byte) string {
	digest := sha256.Sum256(data)
	return strings.ReplaceAll(base64.StdEncoding.EncodeToString(digest[:]), "/", "-") + ".webp"
}

type stickerPackSticker struct {
	Data               []byte
	Emojis             []string
	AccessibilityLabel string
}

type stickerPackInput struct {
	PackID      string
	Name        string
	Publisher   string
	Description string
	Caption     string
	Stickers    []stickerPackSticker
}

type stickerPackArchive struct {
	Zip              []byte
	Stickers         []*waE2E.StickerPackMessage_Sticker
	TrayIconFileName string
}

func validateStickerPackID(id string) error {
	if id == "" || len(id) > 128 {
		return errors.New("sticker pack id must be 1-128 bytes")
	}
	for _, b := range []byte(id) {
		if b == '/' || b == '\\' || b == '.' || b < 0x20 {
			return errors.New("sticker pack id must not contain path separators, dots or control characters")
		}
	}
	return nil
}

// buildStickerPackArchive validates the stickers and writes the pack zip.
// The first sticker doubles as the tray icon. Identical stickers share one entry.
func buildStickerPackArchive(input stickerPackInput) (stickerPackArchive, error) {
	if err := validateStickerPackID(input.PackID); err != nil {
		return stickerPackArchive{}, err
	}
	if strings.TrimSpace(input.Name) == "" {
		return stickerPackArchive{}, errors.New("sticker pack name is required")
	}
	if len(input.Stickers) == 0 || len(input.Stickers) > maxStickerPackStickers {
		return stickerPackArchive{}, fmt.Errorf("sticker pack must contain 1-%d stickers, got %d", maxStickerPackStickers, len(input.Stickers))
	}
	total := 0
	for i, sticker := range input.Stickers {
		if _, err := parseWebPInfo(sticker.Data); err != nil {
			return stickerPackArchive{}, fmt.Errorf("sticker %d: %w", i, err)
		}
		total += len(sticker.Data)
	}
	if total > maxStickerPackInputBytes {
		return stickerPackArchive{}, fmt.Errorf("sticker pack exceeds %d bytes", maxStickerPackInputBytes)
	}

	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)
	add := func(name string, data []byte) error {
		// CRC and sizes go in the local header with no data descriptor: Android's
		// ZipInputStream rejects stored entries that use one ("only DEFLATED
		// entries can have EXT descriptor"), which left every pack tile blank.
		// Fixed timestamps keep the archive reproducible for identical input.
		header := &zip.FileHeader{
			Name:               name,
			Method:             zip.Store,
			Modified:           time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC),
			CRC32:              crc32.ChecksumIEEE(data),
			CompressedSize64:   uint64(len(data)),
			UncompressedSize64: uint64(len(data)),
		}
		entry, err := writer.CreateRaw(header)
		if err != nil {
			return err
		}
		_, err = entry.Write(data)
		return err
	}
	trayIconFileName := input.PackID + ".webp"
	if err := add(trayIconFileName, input.Stickers[0].Data); err != nil {
		return stickerPackArchive{}, err
	}
	seen := map[[32]byte]bool{}
	stickers := make([]*waE2E.StickerPackMessage_Sticker, 0, len(input.Stickers))
	for _, sticker := range input.Stickers {
		digest := sha256.Sum256(sticker.Data)
		fileName := stickerPackFileName(sticker.Data)
		if !seen[digest] {
			seen[digest] = true
			if err := add(fileName, sticker.Data); err != nil {
				return stickerPackArchive{}, err
			}
		}
		info, _ := parseWebPInfo(sticker.Data)
		item := &waE2E.StickerPackMessage_Sticker{
			FileName:   proto.String(fileName),
			IsAnimated: proto.Bool(info.Animated),
			IsLottie:   proto.Bool(false),
			Mimetype:   proto.String(stickerMimeType),
			Emojis:     append([]string{}, sticker.Emojis...),
		}
		if len(item.Emojis) == 0 {
			item.Emojis = []string{defaultStickerEmoji}
		}
		if sticker.AccessibilityLabel != "" {
			item.AccessibilityLabel = proto.String(sticker.AccessibilityLabel)
		}
		stickers = append(stickers, item)
	}
	if err := writer.Close(); err != nil {
		return stickerPackArchive{}, err
	}
	return stickerPackArchive{Zip: buffer.Bytes(), Stickers: stickers, TrayIconFileName: trayIconFileName}, nil
}

// decodeStickerFrame decodes a still WebP, or the first frame of an animated one.
func decodeStickerFrame(data []byte) (image.Image, error) {
	if img, err := webp.Decode(bytes.NewReader(data)); err == nil {
		return img, nil
	}
	frame, err := firstAnimationFrame(data)
	if err != nil {
		return nil, err
	}
	return webp.Decode(bytes.NewReader(frame))
}

// firstAnimationFrame rewraps the first ANMF frame of an animated WebP as a
// standalone still WebP, which golang.org/x/image/webp can decode.
func firstAnimationFrame(data []byte) ([]byte, error) {
	if len(data) < 12 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return nil, errNotWebP
	}
	for offset := 12; offset+8 <= len(data); {
		fourCC := string(data[offset : offset+4])
		size := int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		body := offset + 8
		if size < 0 || body+size > len(data) {
			return nil, errors.New("truncated WebP chunk")
		}
		if fourCC == "ANMF" {
			if size < 16 {
				return nil, errors.New("truncated ANMF frame")
			}
			width := uint24(data[body+6:body+9]) + 1
			height := uint24(data[body+9:body+12]) + 1
			frame := data[body+16 : body+size]
			hasAlpha := false
			for inner := 0; inner+8 <= len(frame); {
				innerSize := int(binary.LittleEndian.Uint32(frame[inner+4 : inner+8]))
				if string(frame[inner:inner+4]) == "ALPH" {
					hasAlpha = true
				}
				inner += 8 + innerSize + innerSize%2
			}
			var out bytes.Buffer
			out.WriteString("RIFF\x00\x00\x00\x00WEBP")
			if hasAlpha {
				vp8x := make([]byte, 18)
				copy(vp8x, "VP8X")
				binary.LittleEndian.PutUint32(vp8x[4:8], 10)
				vp8x[8] = 0x10
				putUint24(vp8x[12:15], width-1)
				putUint24(vp8x[15:18], height-1)
				out.Write(vp8x)
			}
			out.Write(frame)
			result := out.Bytes()
			binary.LittleEndian.PutUint32(result[4:8], uint32(len(result)-8))
			return result, nil
		}
		offset = body + size + size%2
	}
	return nil, errors.New("animated WebP has no frames")
}

func putUint24(b []byte, value uint32) {
	b[0], b[1], b[2] = byte(value), byte(value>>8), byte(value>>16)
}

// stickerPackThumbnail renders WhatsApp's chat-card preview: up to four
// stickers in a 2x2 grid of 108px cells on a white 252px JPEG.
func stickerPackThumbnail(stickers [][]byte) ([]byte, error) {
	images := make([]image.Image, 0, 4)
	for _, data := range stickers {
		if len(images) == 4 {
			break
		}
		if img, err := decodeStickerFrame(data); err == nil {
			images = append(images, img)
		}
	}
	size, cell, pad := stickerPackThumbnailSize, stickerPackThumbCell, stickerPackThumbPadding
	canvas := image.NewRGBA(image.Rect(0, 0, size, size))
	xdraw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.White), image.Point{}, xdraw.Src)
	col0, col1, center := pad, pad+cell+pad, (size-cell)/2
	positions := map[int][]image.Point{
		1: {{center + 10, center}},
		2: {{col0, center}, {col1, center}},
		3: {{col0, col0}, {col1, col0}, {center, col1}},
		4: {{col0, col0}, {col1, col0}, {col0, col1}, {col1, col1}},
	}[len(images)]
	for i, img := range images {
		bounds := img.Bounds()
		ratio := min(float64(cell)/float64(bounds.Dx()), float64(cell)/float64(bounds.Dy()))
		w, h := int(float64(bounds.Dx())*ratio), int(float64(bounds.Dy())*ratio)
		origin := positions[i].Add(image.Pt((cell-w)/2, (cell-h)/2))
		xdraw.CatmullRom.Scale(canvas, image.Rectangle{Min: origin, Max: origin.Add(image.Pt(w, h))}, img, bounds, xdraw.Over, nil)
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, canvas, &jpeg.Options{Quality: 79}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

type mediaKeyUploader func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType, mediaKey []byte) (whatsmeow.UploadResponse, error)

// buildStickerPackMessage uploads the pack and its thumbnail (same media key)
// and returns the StickerPackMessage.
func buildStickerPackMessage(ctx context.Context, upload mediaUploader, uploadWithKey mediaKeyUploader, input stickerPackInput, contextInfo *waE2E.ContextInfo) (*waE2E.Message, error) {
	archive, err := buildStickerPackArchive(input)
	if err != nil {
		return nil, err
	}
	stickerData := make([][]byte, len(input.Stickers))
	for i, sticker := range input.Stickers {
		stickerData[i] = sticker.Data
	}
	thumbnail, err := stickerPackThumbnail(stickerData)
	if err != nil {
		return nil, fmt.Errorf("render sticker pack thumbnail: %w", err)
	}
	thumbnailDigest := sha256.Sum256(thumbnail)
	pack, err := upload(ctx, archive.Zip, whatsmeow.MediaStickerPack)
	if err != nil {
		return nil, fmt.Errorf("upload sticker pack: %w", err)
	}
	thumb, err := uploadWithKey(ctx, thumbnail, whatsmeow.MediaStickerPackThumbnail, pack.MediaKey)
	if err != nil {
		return nil, fmt.Errorf("upload sticker pack thumbnail: %w", err)
	}
	message := &waE2E.StickerPackMessage{
		StickerPackID:       proto.String(input.PackID),
		Name:                proto.String(input.Name),
		Publisher:           proto.String(input.Publisher),
		Stickers:            archive.Stickers,
		FileLength:          proto.Uint64(pack.FileLength),
		FileSHA256:          pack.FileSHA256,
		FileEncSHA256:       pack.FileEncSHA256,
		MediaKey:            pack.MediaKey,
		DirectPath:          proto.String(pack.DirectPath),
		MediaKeyTimestamp:   proto.Int64(time.Now().Unix()),
		ThumbnailSHA256:     thumb.FileSHA256,
		ThumbnailEncSHA256:  thumb.FileEncSHA256,
		ThumbnailDirectPath: proto.String(thumb.DirectPath),
		ThumbnailHeight:     proto.Uint32(stickerPackThumbnailSize),
		ThumbnailWidth:      proto.Uint32(stickerPackThumbnailSize),
		StickerPackSize:     proto.Uint64(uint64(len(archive.Zip))),
		StickerPackOrigin:   waE2E.StickerPackMessage_USER_CREATED.Enum(),
		ImageDataHash:       proto.String(base64.StdEncoding.EncodeToString(thumbnailDigest[:])),
		TrayIconFileName:    proto.String(archive.TrayIconFileName),
		ContextInfo:         contextInfo,
	}
	if input.Caption != "" {
		message.Caption = proto.String(input.Caption)
	}
	if input.Description != "" {
		message.PackDescription = proto.String(input.Description)
	}
	return &waE2E.Message{StickerPackMessage: message}, nil
}
