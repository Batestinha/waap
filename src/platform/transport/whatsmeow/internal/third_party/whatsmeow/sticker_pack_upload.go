// Topomare addition: sticker pack sending support.
//
// A StickerPackMessage carries a single media key that recipients use to
// decrypt both the pack zip and its chat-card thumbnail, so the thumbnail must
// be uploaded encrypted with the pack's key. Upload always mints a fresh key;
// UploadWithMediaKey is otherwise identical.

package whatsmeow

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"fmt"

	"go.mau.fi/whatsmeow/util/cbcutil"
)

// MediaStickerPackThumbnail is the media type of a sticker pack's chat-card thumbnail.
const MediaStickerPackThumbnail MediaType = "WhatsApp Sticker Pack Thumbnail Keys"

func init() {
	mediaTypeToMMSType[MediaStickerPackThumbnail] = "thumbnail-sticker-pack"
}

// UploadWithMediaKey encrypts and uploads plaintext with the given 32-byte media key.
func (cli *Client) UploadWithMediaKey(ctx context.Context, plaintext []byte, appInfo MediaType, mediaKey []byte) (resp UploadResponse, err error) {
	if len(mediaKey) != 32 {
		return resp, fmt.Errorf("media key must be 32 bytes, got %d", len(mediaKey))
	}
	resp.FileLength = uint64(len(plaintext))
	resp.MediaKey = append([]byte(nil), mediaKey...)

	plaintextSHA256 := sha256.Sum256(plaintext)
	resp.FileSHA256 = plaintextSHA256[:]

	iv, cipherKey, macKey, _ := getMediaKeys(resp.MediaKey, appInfo)

	var ciphertext []byte
	ciphertext, err = cbcutil.Encrypt(cipherKey, iv, plaintext)
	if err != nil {
		err = fmt.Errorf("failed to encrypt file: %w", err)
		return
	}

	h := hmac.New(sha256.New, macKey)
	h.Write(iv)
	h.Write(ciphertext)
	dataToUpload := append(ciphertext, h.Sum(nil)[:10]...)

	dataHash := sha256.Sum256(dataToUpload)
	resp.FileEncSHA256 = dataHash[:]

	err = cli.rawUpload(ctx, bytes.NewReader(dataToUpload), uint64(len(dataToUpload)), resp.FileEncSHA256, appInfo, false, &resp)
	return
}
