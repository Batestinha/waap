package daemon

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"time"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"google.golang.org/protobuf/proto"
)

type favoriteSticker struct {
	action *waSyncAction.StickerAction
	at     int64
}

// Private account state stays in the daemon. Only opaque IDs and image bytes
// cross the RPC boundary; encrypted media keys are never sent to the console.
func (s *Server) noteFavoriteSticker(index []string, action *waSyncAction.StickerAction, at int64) {
	if len(index) != 2 || index[0] != appstate.IndexFavoriteSticker || action == nil {
		return
	}
	digest, err := base64.StdEncoding.DecodeString(index[1])
	if err != nil || len(digest) != 32 {
		return
	}
	id := hex.EncodeToString(digest)
	s.favoriteStickerMu.Lock()
	defer s.favoriteStickerMu.Unlock()
	if s.favoriteStickers == nil {
		s.favoriteStickers = make(map[string]favoriteSticker)
	}
	if action.GetIsFavorite() && !action.GetIsLottie() {
		s.favoriteStickers[id] = favoriteSticker{action: proto.Clone(action).(*waSyncAction.StickerAction), at: at}
	} else {
		delete(s.favoriteStickers, id)
	}
}

func (s *Server) handleFavoriteStickerList(w http.ResponseWriter, r *http.Request) {
	client, err := s.requireClient()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	s.favoriteStickerLoadMu.Lock()
	s.favoriteStickerMu.Lock()
	loaded := s.favoriteStickersLoaded
	s.favoriteStickerMu.Unlock()
	if !loaded {
		err = client.FetchAppState(r.Context(), appstate.WAPatchRegularLow, true, false)
		if errors.Is(err, appstate.ErrMismatchingLTHash) {
			_, recoveryErr := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, sendAppStateRecoveryRequest(r.Context(), client, appstate.WAPatchRegularLow))
			if recoveryErr == nil || errors.Is(recoveryErr, errAppStateRecoveryPending) {
				// Recovery is a peer protocol sync with our own primary device.
				// Its verified snapshot emits the full favourite collection.
				deadline := time.NewTimer(40 * time.Second)
				ticker := time.NewTicker(250 * time.Millisecond)
			waiting:
				for {
					s.favoriteStickerMu.Lock()
					ready := s.favoriteStickersLoaded
					s.favoriteStickerMu.Unlock()
					if ready {
						err = nil
						break
					}
					select {
					case <-r.Context().Done():
						err = r.Context().Err()
						break waiting
					case <-deadline.C:
						break waiting
					case <-ticker.C:
					}
				}
				ticker.Stop()
				deadline.Stop()
			}
		}
		if err == nil {
			s.favoriteStickerMu.Lock()
			s.favoriteStickersLoaded = true
			s.favoriteStickerMu.Unlock()
		}
	}
	s.favoriteStickerLoadMu.Unlock()
	if err != nil {
		writeError(w, 503, "Sticker favourites could not be synchronized. Try again.")
		return
	}
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	if offset < 0 {
		offset = 0
	}
	s.favoriteStickerMu.Lock()
	defer s.favoriteStickerMu.Unlock()
	ids := make([]string, 0, len(s.favoriteStickers))
	for id := range s.favoriteStickers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		left, right := s.favoriteStickers[ids[i]], s.favoriteStickers[ids[j]]
		if left.at != right.at {
			return left.at > right.at
		}
		return ids[i] < ids[j]
	})
	if offset > len(ids) {
		offset = len(ids)
	}
	end := offset + 30
	if end > len(ids) {
		end = len(ids)
	}
	items := make([]map[string]any, 0, end-offset)
	for _, id := range ids[offset:end] {
		a := s.favoriteStickers[id].action
		items = append(items, map[string]any{"id": id, "width": a.GetWidth(), "height": a.GetHeight(), "mimeType": "image/webp"})
	}
	writeJSON(w, 200, map[string]any{"items": items, "hasMore": end < len(ids), "nextOffset": end, "total": len(ids)})
}

func (s *Server) handleFavoriteStickerImage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("stickerId")
	digest, err := hex.DecodeString(id)
	if err != nil || len(digest) != 32 {
		writeError(w, 400, "Invalid sticker ID")
		return
	}
	s.favoriteStickerMu.Lock()
	action := s.favoriteStickers[id].action
	if action != nil {
		action = proto.Clone(action).(*waSyncAction.StickerAction)
	}
	s.favoriteStickerMu.Unlock()
	if action == nil {
		writeError(w, 404, "Favourite sticker unavailable")
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, 503, err.Error())
		return
	}
	data, err := client.Download(r.Context(), &waE2E.StickerMessage{URL: action.URL, DirectPath: action.DirectPath, MediaKey: action.MediaKey, FileEncSHA256: action.FileEncSHA256, FileSHA256: digest, FileLength: action.FileLength, Mimetype: proto.String("image/webp")})
	if err != nil {
		writeError(w, 503, "Favourite sticker could not be downloaded")
		return
	}
	if len(data) > maxFavoriteStickerBytes {
		writeError(w, 413, "Sticker too large")
		return
	}
	if _, err = parseWebPInfo(data); err != nil {
		writeError(w, 422, "Invalid sticker image")
		return
	}
	writeJSON(w, 200, map[string]any{"mimeType": "image/webp", "filename": id + ".webp", "dataBase64": base64.StdEncoding.EncodeToString(data)})
}
