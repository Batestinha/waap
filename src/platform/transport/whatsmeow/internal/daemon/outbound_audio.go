package daemon

import (
	"context"
	"encoding/binary"
	"fmt"
	"math"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"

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
	audio := &waE2E.AudioMessage{
		URL: proto.String(stored.URL), Mimetype: proto.String(request.MimeType),
		PTT: proto.Bool(request.Voice), ContextInfo: contextInfo, FileSHA256: stored.FileSHA256,
		FileLength: proto.Uint64(stored.FileLength), MediaKey: stored.MediaKey,
		FileEncSHA256: stored.FileEncSHA256, DirectPath: proto.String(stored.DirectPath),
	}
	message := &waE2E.Message{AudioMessage: audio}
	if request.Voice {
		if seconds, ok := oggOpusSeconds(data); ok {
			audio.Seconds = proto.Uint32(seconds)
		}
		if request.ViewOnce {
			audio.ViewOnce = proto.Bool(true)
			return &waE2E.Message{ViewOnceMessageV2Extension: &waE2E.FutureProofMessage{Message: message}}, nil
		}
	}
	return message, nil
}

// Ogg Opus counts decoded samples at 48 kHz regardless of the input rate.
// The final granule includes the decoder pre-skip but excludes end padding.
func oggOpusSeconds(data []byte) (uint32, bool) {
	const (
		continued = 1
		bos       = 2
		eos       = 4
	)
	var serial, sequence uint32
	var preSkip, lastGranule uint64
	var packetContinues bool
	for len(data) >= 27 {
		if string(data[:4]) != "OggS" || data[4] != 0 || data[5]&^byte(continued|bos|eos) != 0 {
			break
		}
		headerSize := 27 + int(data[26])
		if headerSize == 27 || headerSize > len(data) {
			break
		}
		lacing := data[27:headerSize]
		pageSize := headerSize
		packets := 0
		for _, size := range lacing {
			pageSize += int(size)
			if size != 255 {
				packets++
			}
		}
		if pageSize > len(data) || oggPageChecksum(data[:pageSize]) != binary.LittleEndian.Uint32(data[22:26]) {
			break
		}
		flags := data[5]
		pageSerial := binary.LittleEndian.Uint32(data[14:18])
		granule := binary.LittleEndian.Uint64(data[6:14])
		if binary.LittleEndian.Uint32(data[18:22]) != sequence || (flags&continued != 0) != packetContinues {
			break
		}
		packetContinues = lacing[len(lacing)-1] == 255
		payload := data[headerSize:pageSize]
		if sequence == 0 {
			if flags != bos || granule != 0 || packets != 1 || packetContinues ||
				len(payload) < 19 || string(payload[:8]) != "OpusHead" || payload[8] == 0 || payload[8] > 15 || payload[9] == 0 {
				break
			}
			serial = pageSerial
			preSkip = uint64(binary.LittleEndian.Uint16(payload[10:12]))
		} else if pageSerial != serial || flags&bos != 0 {
			break
		} else if sequence == 1 && (len(payload) < 8 || string(payload[:8]) != "OpusTags" || flags&eos != 0) {
			break
		}
		if granule != math.MaxUint64 {
			if granule < lastGranule || granule > math.MaxInt64 {
				break
			}
			lastGranule = granule
		}
		if flags&eos != 0 {
			if pageSize != len(data) || packetContinues || granule == math.MaxUint64 || granule < preSkip {
				break
			}
			seconds := max(1, (granule-preSkip+24000)/48000)
			if seconds <= math.MaxUint32 {
				return uint32(seconds), true
			}
			break
		}
		data = data[pageSize:]
		sequence++
	}
	return 0, false
}

// Ogg uses the non-reflected CRC-32 polynomial with no initial or final XOR.
var oggChecksumTable = func() (table [256]uint32) {
	for i := range table {
		remainder := uint32(i) << 24
		for range 8 {
			if remainder&(1<<31) != 0 {
				remainder = (remainder << 1) ^ 0x04c11db7
			} else {
				remainder <<= 1
			}
		}
		table[i] = remainder
	}
	return
}()

func oggPageChecksum(page []byte) uint32 {
	var checksum uint32
	for i, value := range page {
		if i >= 22 && i < 26 {
			value = 0
		}
		checksum = (checksum << 8) ^ oggChecksumTable[byte(checksum>>24)^value]
	}
	return checksum
}
