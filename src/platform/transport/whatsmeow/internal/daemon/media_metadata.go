package daemon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"math"

	"google.golang.org/protobuf/proto"
)

const maxPhotoPixels = 12 * 1024 * 1024
const maxPhotoSide = 8192
const thumbnailSide = 72

// Only one full photo decode can be in flight in this daemon.
var thumbnailDecode = make(chan struct{}, 1)

func photoMetadata(data []byte, mime string, viewOnce bool) (width, height *uint32, thumbnail []byte) {
	if mime != "image/jpeg" && mime != "image/png" {
		return nil, nil, nil
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || mime != "image/"+format || config.Width < 1 || config.Height < 1 ||
		config.Width > maxPhotoSide || config.Height > maxPhotoSide || config.Width > maxPhotoPixels/config.Height {
		return nil, nil, nil
	}
	orientation := 1
	if format == "jpeg" {
		orientation = jpegOrientation(data)
	}
	w, h := config.Width, config.Height
	if orientation >= 5 {
		w, h = h, w
	}
	if viewOnce {
		return proto.Uint32(uint32(w)), proto.Uint32(uint32(h)), nil
	}
	thumbnailDecode <- struct{}{}
	defer func() { <-thumbnailDecode }()
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, nil, nil
	}
	tw, th := w, h
	if largest := max(w, h); largest > thumbnailSide {
		tw, th = max(1, w*thumbnailSide/largest), max(1, h*thumbnailSide/largest)
	}
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	for y := 0; y < th; y++ {
		for x := 0; x < tw; x++ {
			sx, sy := orientedPixel((2*x+1)*w/(2*tw), (2*y+1)*h/(2*th), config.Width, config.Height, orientation)
			r, g, b, a := src.At(sx, sy).RGBA()
			// Composite transparent PNG pixels onto white for the JPEG preview.
			dst.SetRGBA(x, y, color.RGBA{R: uint8((r + 65535 - a) >> 8), G: uint8((g + 65535 - a) >> 8), B: uint8((b + 65535 - a) >> 8), A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, dst, &jpeg.Options{Quality: 65}); err == nil {
		thumbnail = encoded.Bytes()
	}
	return proto.Uint32(uint32(w)), proto.Uint32(uint32(h)), thumbnail
}

func orientedPixel(x, y, w, h, orientation int) (int, int) {
	switch orientation {
	case 2:
		return w - 1 - x, y
	case 3:
		return w - 1 - x, h - 1 - y
	case 4:
		return x, h - 1 - y
	case 5:
		return y, x
	case 6:
		return y, h - 1 - x
	case 7:
		return w - 1 - y, h - 1 - x
	case 8:
		return w - 1 - y, x
	default:
		return x, y
	}
}

func jpegOrientation(data []byte) int {
	if len(data) < 2 || data[0] != 0xff || data[1] != 0xd8 {
		return 1
	}
	data = data[2:]
	for markers := 0; markers < 256 && len(data) >= 4 && data[0] == 0xff; markers++ {
		if data[1] == 0xff {
			data = data[1:]
			continue
		}
		marker := data[1]
		if marker == 0xda || marker == 0xd9 {
			break
		}
		size := int(binary.BigEndian.Uint16(data[2:4]))
		if size < 2 || size > len(data)-2 {
			break
		}
		payload := data[4 : 2+size]
		if marker == 0xe1 && bytes.HasPrefix(payload, []byte("Exif\x00\x00")) {
			return tiffOrientation(payload[6:])
		}
		data = data[2+size:]
	}
	return 1
}

func tiffOrientation(tiff []byte) int {
	if len(tiff) < 8 {
		return 1
	}
	var order binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 1
	}
	offset := order.Uint32(tiff[4:8])
	if order.Uint16(tiff[2:4]) != 42 || offset < 8 || uint64(offset)+2 > uint64(len(tiff)) {
		return 1
	}
	entries := tiff[offset:]
	count := int(order.Uint16(entries))
	entries = entries[2:]
	for i := 0; i < count && len(entries) >= 12; i++ {
		if order.Uint16(entries[:2]) == 0x112 && order.Uint16(entries[2:4]) == 3 && order.Uint32(entries[4:8]) == 1 {
			if value := int(order.Uint16(entries[8:10])); value >= 1 && value <= 8 {
				return value
			}
			break
		}
		entries = entries[12:]
	}
	return 1
}

// Each lookup walks box headers and jumps over their payloads, including mdat.
func mp4Box(data []byte, tag string) (box, rest []byte) {
	for count := 0; count < 1024 && len(data) >= 8; count++ {
		size := uint64(binary.BigEndian.Uint32(data))
		header := uint64(8)
		switch size {
		case 0:
			size = uint64(len(data))
		case 1:
			header = 16
			if len(data) < 16 {
				return nil, nil
			}
			size = binary.BigEndian.Uint64(data[8:16])
		}
		if size < header || size > uint64(len(data)) {
			return nil, nil
		}
		if string(data[4:8]) == tag {
			return data[header:size], data[size:]
		}
		data = data[size:]
	}
	return nil, nil
}

func mp4Metadata(data []byte) (width, height, seconds *uint32) {
	movie, _ := mp4Box(data, "moov")
	for count := 0; count < 64; count++ {
		track, rest := mp4Box(movie, "trak")
		if track == nil {
			break
		}
		movie = rest
		media, _ := mp4Box(track, "mdia")
		handler, _ := mp4Box(media, "hdlr")
		if len(handler) < 12 || string(handler[8:12]) != "vide" {
			continue
		}
		header, _ := mp4Box(track, "tkhd")
		w, h := mp4TrackDimensions(header)
		if w != 0 && h != 0 {
			width, height = proto.Uint32(w), proto.Uint32(h)
		}
		duration, _ := mp4Box(media, "mdhd")
		return width, height, mp4TrackSeconds(duration)
	}
	return nil, nil, nil
}

func mp4TrackDimensions(data []byte) (uint32, uint32) {
	if len(data) < 84 || data[0] > 1 {
		return 0, 0
	}
	offset := 40
	if data[0] == 1 {
		offset += 12
	}
	if len(data) < offset+44 {
		return 0, 0
	}
	u32 := binary.BigEndian.Uint32
	w, h := u32(data[offset+36:])>>16, u32(data[offset+40:])>>16
	a, b, c, d := int32(u32(data[offset:])), int32(u32(data[offset+4:])), int32(u32(data[offset+12:])), int32(u32(data[offset+16:]))
	switch {
	case a == 0 && d == 0 && (b == 65536 || b == -65536) && (c == 65536 || c == -65536):
		return h, w
	case b == 0 && c == 0 && (a == 65536 || a == -65536) && (d == 65536 || d == -65536):
		return w, h
	default:
		return 0, 0
	}
}

func mp4TrackSeconds(data []byte) *uint32 {
	if len(data) < 20 {
		return nil
	}
	var scale, duration uint64
	switch data[0] {
	case 0:
		scale = uint64(binary.BigEndian.Uint32(data[12:16]))
		duration = uint64(binary.BigEndian.Uint32(data[16:20]))
		if duration == math.MaxUint32 {
			return nil
		}
	case 1:
		if len(data) < 32 {
			return nil
		}
		scale = uint64(binary.BigEndian.Uint32(data[20:24]))
		duration = binary.BigEndian.Uint64(data[24:32])
		if duration == math.MaxUint64 {
			return nil
		}
	default:
		return nil
	}
	if scale == 0 || duration == 0 {
		return nil
	}
	seconds := duration / scale
	if duration%scale != 0 {
		seconds++
	}
	if seconds > math.MaxUint32 {
		return nil
	}
	return proto.Uint32(uint32(seconds))
}
