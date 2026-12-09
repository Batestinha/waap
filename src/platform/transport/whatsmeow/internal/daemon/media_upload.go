package daemon

// Uploads a file to WhatsApp's media servers without sending it, for records the account runtime
// builds itself (archived media in shared group history).

import (
	"encoding/base64"
	"errors"
	"io"
	"net/http"

	"go.mau.fi/whatsmeow"
)

const mediaUploadMaxBytes = 16 << 20

var mediaUploadTypes = map[string]whatsmeow.MediaType{
	"image":    whatsmeow.MediaImage,
	"video":    whatsmeow.MediaVideo,
	"audio":    whatsmeow.MediaAudio,
	"ptt":      whatsmeow.MediaAudio,
	"document": whatsmeow.MediaDocument,
	"sticker":  whatsmeow.MediaImage,
}

type mediaUploadResponse struct {
	DirectPath    string `json:"directPath"`
	MediaKey      string `json:"mediaKey"`
	FileSHA256    string `json:"fileSha256"`
	FileEncSHA256 string `json:"fileEncSha256"`
	FileLength    uint64 `json:"fileLength"`
	// When the media key was made (unix seconds), for the record's mediaKeyTimestamp.
	MediaKeyTimestamp int64 `json:"mediaKeyTimestamp"`
}

func (s *Server) handleMediaUpload(w http.ResponseWriter, r *http.Request) {
	mediaType, ok := mediaUploadTypes[r.URL.Query().Get("kind")]
	if !ok {
		writeError(w, http.StatusBadRequest, "kind must be image, video, audio, ptt, document or sticker")
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, mediaUploadMaxBytes))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, "the file is larger than 16 MiB")
		return
	case err != nil:
		writeError(w, http.StatusBadRequest, err.Error())
		return
	case len(data) == 0:
		writeError(w, http.StatusBadRequest, "the file is empty")
		return
	}
	upload := s.groupHistory.upload
	if upload == nil {
		client, err := s.requireClient()
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		upload = client.Upload
	}
	now := s.groupHistory.unix()
	uploaded, err := upload(r.Context(), data, mediaType)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, mediaUploadResponse{
		DirectPath:        uploaded.DirectPath,
		MediaKey:          base64.StdEncoding.EncodeToString(uploaded.MediaKey),
		FileSHA256:        base64.StdEncoding.EncodeToString(uploaded.FileSHA256),
		FileEncSHA256:     base64.StdEncoding.EncodeToString(uploaded.FileEncSHA256),
		FileLength:        uploaded.FileLength,
		MediaKeyTimestamp: now,
	})
}
