package daemon

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/draw"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const maxGroupPictureBytes = 16 << 20

func squareGroupJPEG(data []byte, side int) ([]byte, error) {
	if len(data) == 0 || len(data) > maxGroupPictureBytes {
		return nil, errors.New("group picture exceeds the supported size")
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if config.Width < 1 || config.Height < 1 || int64(config.Width) > 64_000_000/int64(config.Height) {
		return nil, errors.New("group picture has invalid or excessive dimensions")
	}
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	bounds := source.Bounds()
	size := min(bounds.Dx(), bounds.Dy())
	start := bounds.Min.Add(image.Pt((bounds.Dx()-size)/2, (bounds.Dy()-size)/2))
	square := image.Rectangle{Min: start, Max: start.Add(image.Pt(size, size))}
	result := image.NewRGBA(image.Rect(0, 0, side, side))
	draw.Draw(result, result.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	xdraw.ApproxBiLinear.Scale(result, result.Bounds(), source, square, draw.Over, nil)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, result, &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Only the authenticated WhatsApp response supplies the preview URL.
func readProfilePreview(ctx context.Context, client *whatsmeow.Client, jid types.JID) ([]byte, string, bool, int, error) {
	info, err := client.GetProfilePictureInfo(ctx, jid, &whatsmeow.GetProfilePictureParams{Preview: true})
	if errors.Is(err, whatsmeow.ErrProfilePictureNotSet) {
		return nil, "", true, 0, nil
	}
	if errors.Is(err, whatsmeow.ErrProfilePictureUnauthorized) {
		return nil, "", false, 0, nil
	}
	if err != nil {
		return nil, "", false, http.StatusInternalServerError, err
	}
	if info == nil || strings.TrimSpace(info.URL) == "" {
		return nil, "", false, 0, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, info.URL, nil)
	if err != nil {
		return nil, "", false, http.StatusInternalServerError, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, "", false, http.StatusBadGateway, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, "", false, 0, nil
	}
	const limit = 2 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, "", false, http.StatusBadGateway, err
	}
	if len(data) == 0 || len(data) > limit {
		return nil, "", false, 0, nil
	}
	mime := strings.TrimSpace(strings.Split(res.Header.Get("Content-Type"), ";")[0])
	if mime == "" {
		mime = "image/jpeg"
	}
	return data, mime, false, 0, nil
}

func groupInviteThumbnail(ctx context.Context, client *whatsmeow.Client, jid types.JID) []byte {
	previewCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	data, _, _, _, err := readProfilePreview(previewCtx, client, jid)
	if err != nil || len(data) == 0 {
		return nil
	}
	thumb, _ := squareGroupJPEG(data, 96)
	return thumb
}

func (s *Server) groupForPicture(w http.ResponseWriter, r *http.Request, chatID string) (*whatsmeow.Client, types.JID, bool) {
	client, info, ok := s.groupForMutation(w, r, chatID)
	if !ok {
		return nil, types.EmptyJID, false
	}
	if info.IsLocked && !s.groupCapabilities(info).BotIsAdmin {
		writeError(w, http.StatusForbidden, "only group administrators can change this group's picture")
		return nil, types.EmptyJID, false
	}
	return client, info.JID, true
}
