package daemon

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestPhotoMetadata(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 200, 100))
	for y := 0; y < 100; y++ {
		for x := 0; x < 200; x++ {
			pixel := color.RGBA{R: 235, A: 255}
			if x >= 100 {
				pixel = color.RGBA{B: 235, A: 255}
			}
			img.SetRGBA(x, y, pixel)
		}
	}
	var jpg, pngBytes bytes.Buffer
	if err := jpeg.Encode(&jpg, img, nil); err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(&pngBytes, img); err != nil {
		t.Fatal(err)
	}

	// EXIF APP1 with a single big-endian Orientation entry set to 6.
	exif := []byte{0xff, 0xe1, 0, 34, 'E', 'x', 'i', 'f', 0, 0,
		'M', 'M', 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0}
	rotated := append(append(append([]byte{}, jpg.Bytes()[:2]...), exif...), jpg.Bytes()[2:]...)

	for _, test := range []struct {
		name, mime     string
		data           []byte
		width, height  uint32
		thumbW, thumbH int
		once           bool
	}{
		{"JPEG", "image/jpeg", jpg.Bytes(), 200, 100, 72, 36, false},
		{"PNG", "image/png", pngBytes.Bytes(), 200, 100, 72, 36, false},
		{"EXIF", "image/jpeg", rotated, 100, 200, 36, 72, false},
		{"view once", "image/jpeg", rotated, 100, 200, 0, 0, true},
		{"view once PNG header only", "image/png", pngBytes.Bytes()[:33], 200, 100, 0, 0, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			width, height, thumb := photoMetadata(test.data, test.mime, test.once)
			if width == nil || height == nil || *width != test.width || *height != test.height {
				t.Fatalf("want %dx%d, got %v × %v", test.width, test.height, width, height)
			}
			if test.once {
				if thumb != nil {
					t.Fatal("view-once photo has a thumbnail")
				}
				return
			}
			result, err := jpeg.Decode(bytes.NewReader(thumb))
			if err != nil || len(thumb) > 4096 {
				t.Fatalf("invalid thumbnail (%d bytes): %v", len(thumb), err)
			}
			if result.Bounds().Dx() != test.thumbW || result.Bounds().Dy() != test.thumbH {
				t.Fatalf("unexpected thumbnail bounds: %v", result.Bounds())
			}
			if test.name == "EXIF" {
				rTop, _, bTop, _ := result.At(18, 8).RGBA()
				rBottom, _, bBottom, _ := result.At(18, 64).RGBA()
				if rTop <= bTop || bBottom <= rBottom {
					t.Fatal("thumbnail pixels did not rotate with the dimensions")
				}
			}
		})
	}
	if width, height, thumb := photoMetadata(pngBytes.Bytes()[:35], "image/png", false); width != nil || height != nil || thumb != nil {
		t.Fatal("unexpected thumbnail metadata for an incomplete PNG body")
	}
	large := append([]byte{}, pngBytes.Bytes()...)
	binary.BigEndian.PutUint32(large[16:20], 5000)
	binary.BigEndian.PutUint32(large[20:24], 5000)
	binary.BigEndian.PutUint32(large[29:33], crc32.ChecksumIEEE(large[12:29]))
	if cfg, err := png.DecodeConfig(bytes.NewReader(large)); err != nil || cfg.Width != 5000 {
		t.Fatalf("oversize fixture header is invalid: %#v %v", cfg, err)
	}
	for name, input := range map[string][]byte{"corrupt": []byte("damaged file"), "oversize": large, "truncated header": pngBytes.Bytes()[:32]} {
		t.Run(name, func(t *testing.T) {
			for _, viewOnce := range []bool{false, true} {
				if width, height, thumb := photoMetadata(input, "image/png", viewOnce); width != nil || height != nil || thumb != nil {
					t.Fatal("unexpected metadata for an invalid or oversize photo")
				}
			}
		})
	}
}

func TestMP4MetadataReadsVideoTrack(t *testing.T) {
	box := func(tag string, members ...[]byte) []byte {
		data := make([]byte, 8)
		copy(data[4:], tag)
		for _, member := range members {
			data = append(data, member...)
		}
		binary.BigEndian.PutUint32(data[:4], uint32(len(data)))
		return data
	}
	u32 := binary.BigEndian.PutUint32
	header := make([]byte, 84)
	u32(header[44:], 65536)
	u32(header[52:], uint32(65536*65535))
	u32(header[76:], 1920<<16)
	u32(header[80:], 1080<<16)
	handler := make([]byte, 12)
	copy(handler[8:], "vide")
	duration := make([]byte, 20)
	u32(duration[12:], 1000)
	u32(duration[16:], 3500)
	mp4 := box("moov", box("trak", box("tkhd", header), box("mdia", box("hdlr", handler), box("mdhd", duration))))
	width, height, seconds := mp4Metadata(append(box("mdat", []byte("ignored")), mp4...))
	if width == nil || height == nil || seconds == nil || *width != 1080 || *height != 1920 || *seconds != 4 {
		t.Fatalf("unexpected MP4 metadata: %v %v %v", width, height, seconds)
	}
	if w, h, s := mp4Metadata(mp4[:len(mp4)-1]); w != nil || h != nil || s != nil {
		t.Fatal("truncated MP4 returned metadata")
	}
}
