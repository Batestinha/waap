// Topomare addition: sending recent group history to added members.
//
// A member who adds people to a group can send them the group's recent messages
// as an encrypted GroupHistory bundle. The bundle is uploaded like media under
// the "group-history" MMS path. Its media key is expanded with the HKDF info
// "Group History" (not "WhatsApp ... Keys") and the upload is sent as
// application/protobuf, as the former WABP sender (Baileys) did.
//
// The sender encrypts the bundle for each receiving device itself
// (DangerousInternals().EncryptMessageForDevices). LockMessageSend lets it hold
// the lock SendMessage holds while encrypting, so no Signal session is used by
// two sends at once.

package whatsmeow

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"go.mau.fi/util/random"

	"go.mau.fi/whatsmeow/util/cbcutil"
)

// MediaGroupHistory is the media type of a group history bundle.
const MediaGroupHistory MediaType = "Group History"

func init() {
	mediaTypeToMMSType[MediaGroupHistory] = "group-history"
}

// LockMessageSend acquires the lock SendMessage holds while it encrypts and sends a message, and
// returns the function that releases it.
func (cli *Client) LockMessageSend() (unlock func()) {
	cli.messageSendLock.Lock()
	return cli.messageSendLock.Unlock
}

// UploadGroupHistory encrypts a compressed GroupHistory bundle with a new media key and uploads it.
func (cli *Client) UploadGroupHistory(ctx context.Context, plaintext []byte) (resp UploadResponse, err error) {
	if cli == nil {
		return resp, ErrClientIsNil
	}
	if cli.MessengerConfig != nil {
		return resp, errors.New("group history bundles are only uploaded by WhatsApp clients")
	}
	resp.FileLength = uint64(len(plaintext))
	resp.MediaKey = random.Bytes(32)
	plaintextSHA256 := sha256.Sum256(plaintext)
	resp.FileSHA256 = plaintextSHA256[:]

	iv, cipherKey, macKey, _ := getMediaKeys(resp.MediaKey, MediaGroupHistory)
	ciphertext, err := cbcutil.Encrypt(cipherKey, iv, plaintext)
	if err != nil {
		return resp, fmt.Errorf("failed to encrypt group history: %w", err)
	}
	h := hmac.New(sha256.New, macKey)
	h.Write(iv)
	h.Write(ciphertext)
	dataToUpload := append(ciphertext, h.Sum(nil)[:10]...)
	dataHash := sha256.Sum256(dataToUpload)
	resp.FileEncSHA256 = dataHash[:]

	mediaConn, err := cli.refreshMediaConn(ctx, false)
	if err != nil {
		return resp, fmt.Errorf("failed to refresh media connections: %w", err)
	}
	if len(mediaConn.Hosts) == 0 {
		return resp, errors.New("no media upload host")
	}
	token := base64.URLEncoding.EncodeToString(resp.FileEncSHA256)
	uploadURL := url.URL{
		Scheme:   "https",
		Host:     mediaConn.Hosts[0].Hostname,
		Path:     fmt.Sprintf("/mms/%s/%s", mediaTypeToMMSType[MediaGroupHistory], token),
		RawQuery: url.Values{"auth": []string{mediaConn.Auth}, "token": []string{token}}.Encode(),
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, uploadURL.String(), bytes.NewReader(dataToUpload))
	if err != nil {
		return resp, fmt.Errorf("failed to prepare request: %w", err)
	}
	req.ContentLength = int64(len(dataToUpload))
	req.Header.Set("Content-Type", "application/protobuf")
	req.Header.Set("Origin", cli.getMediaOrigin())
	req.Header.Set("Referer", cli.getMediaOrigin()+"/")
	if userAgent := cli.getUserAgent(); userAgent != "" {
		req.Header.Set("User-Agent", userAgent)
	}
	httpResp, err := cli.mediaHTTP.Do(req)
	if err != nil {
		return resp, fmt.Errorf("failed to execute request: %w", err)
	}
	defer httpResp.Body.Close()
	if httpResp.StatusCode != http.StatusOK {
		return resp, fmt.Errorf("upload failed with status code %d", httpResp.StatusCode)
	}
	if err = json.NewDecoder(httpResp.Body).Decode(&resp); err != nil {
		return resp, fmt.Errorf("failed to parse upload response: %w", err)
	}
	return resp, nil
}
