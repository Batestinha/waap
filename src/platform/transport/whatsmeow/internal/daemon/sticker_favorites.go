package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// Favourite stickers are the only sticker collection WhatsApp syncs across an
// account's devices (installed packs stay local to each phone). A favourite is
// a "favoriteSticker" app state mutation in the regular_low collection,
// indexed by the sticker file's SHA-256 and carrying the uploaded media
// references (WhatsApp Web's WAWebStickersFavoriteSyncAction, version 7).
const (
	favoriteStickerActionVersion = 7
	maxFavoriteStickersPerPatch  = 30
	maxFavoriteStickerBytes      = 1 << 20
)

type favoriteStickerInput struct {
	Data []byte
}

func buildFavoriteStickerMutation(data []byte, info webpInfo, uploaded whatsmeow.UploadResponse, favorite bool) appstate.MutationInfo {
	digest := sha256.Sum256(data)
	return appstate.MutationInfo{
		Index:   []string{appstate.IndexFavoriteSticker, base64.StdEncoding.EncodeToString(digest[:])},
		Version: favoriteStickerActionVersion,
		Value: &waSyncAction.SyncActionValue{StickerAction: &waSyncAction.StickerAction{
			URL:           proto.String(uploaded.URL),
			FileEncSHA256: uploaded.FileEncSHA256,
			MediaKey:      uploaded.MediaKey,
			Mimetype:      proto.String(stickerMimeType),
			Height:        proto.Uint32(info.Height),
			Width:         proto.Uint32(info.Width),
			DirectPath:    proto.String(uploaded.DirectPath),
			FileLength:    proto.Uint64(uploaded.FileLength),
			IsFavorite:    proto.Bool(favorite),
			IsLottie:      proto.Bool(false),
		}},
	}
}

// buildFavoriteStickersPatch uploads each sticker (favourites reference real
// media that devices download) and returns one regular_low patch.
func buildFavoriteStickersPatch(ctx context.Context, upload mediaUploader, stickers []favoriteStickerInput, favorite bool) (appstate.PatchInfo, error) {
	if len(stickers) == 0 || len(stickers) > maxFavoriteStickersPerPatch {
		return appstate.PatchInfo{}, fmt.Errorf("favourite 1-%d stickers per request, got %d", maxFavoriteStickersPerPatch, len(stickers))
	}
	mutations := make([]appstate.MutationInfo, 0, len(stickers))
	for i, sticker := range stickers {
		if len(sticker.Data) > maxFavoriteStickerBytes {
			return appstate.PatchInfo{}, fmt.Errorf("sticker %d exceeds %d bytes", i, maxFavoriteStickerBytes)
		}
		info, err := parseWebPInfo(sticker.Data)
		if err != nil {
			return appstate.PatchInfo{}, fmt.Errorf("sticker %d: %w", i, err)
		}
		uploaded, err := upload(ctx, sticker.Data, whatsmeow.MediaImage)
		if err != nil {
			return appstate.PatchInfo{}, fmt.Errorf("upload sticker %d: %w", i, err)
		}
		mutations = append(mutations, buildFavoriteStickerMutation(sticker.Data, info, uploaded, favorite))
	}
	return appstate.PatchInfo{Type: appstate.WAPatchRegularLow, Mutations: mutations}, nil
}

// sendAppStateWithRecovery retries a rejected update once after catching up. An
// incremental catch-up cannot repair a local copy that no longer matches
// WhatsApp's (a mismatching LTHash), so that case replaces it with a full sync.
func sendAppStateWithRecovery(send func() error, fetch func(fullSync bool) error) error {
	err := send()
	if err == nil {
		return nil
	}
	if fetchErr := fetch(false); fetchErr != nil {
		if !errors.Is(err, appstate.ErrMismatchingLTHash) && !errors.Is(fetchErr, appstate.ErrMismatchingLTHash) {
			return fmt.Errorf("%w (resync failed: %v)", err, fetchErr)
		}
		if fullErr := fetch(true); fullErr != nil {
			return fmt.Errorf("%w (full resync failed: %v)", err, fullErr)
		}
	}
	return send()
}

func (s *Server) handleFavoriteStickers(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 48<<20)
	var request rpc.FavoriteStickersRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	stickers := make([]favoriteStickerInput, 0, len(request.Stickers))
	for i, sticker := range request.Stickers {
		data, err := base64.StdEncoding.DecodeString(sticker.DataBase64)
		if err != nil {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid sticker %d data: %v", i, err))
			return
		}
		stickers = append(stickers, favoriteStickerInput{Data: data})
	}
	patch, err := buildFavoriteStickersPatch(r.Context(), func(ctx context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		return client.Upload(ctx, data, mediaType)
	}, stickers, request.Favorite)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, errNotWebP) || len(stickers) == 0 || len(stickers) > maxFavoriteStickersPerPatch {
			status = http.StatusBadRequest
		}
		writeError(w, status, err.Error())
		return
	}
	// Serialise app state writes with contact saves; on a conflict, resync the
	// collection once and retry, as the contact save path does.
	s.contactSaveMu.Lock()
	defer s.contactSaveMu.Unlock()
	err = sendAppStateWithRecovery(
		func() error { return client.SendAppState(r.Context(), patch) },
		func(fullSync bool) error {
			return client.FetchAppState(r.Context(), appstate.WAPatchRegularLow, fullSync, false)
		},
	)
	if err != nil {
		if errors.Is(err, appstate.ErrMismatchingLTHash) {
			// Neither a catch-up nor a full sync could verify the collection, so
			// only the primary device's copy can repair it. The job retries later.
			_, recoveryErr := s.requestAppStateRecovery(appstate.WAPatchRegularLow, false, sendAppStateRecoveryRequest(r.Context(), client, appstate.WAPatchRegularLow))
			switch {
			case recoveryErr == nil:
				err = fmt.Errorf("%w (recovery requested from the primary device; retry later)", err)
			case errors.Is(recoveryErr, errAppStateRecoveryPending):
				err = fmt.Errorf("%w (recovery already requested; retry later)", err)
			default:
				err = fmt.Errorf("%w (recovery request failed: %v)", err, recoveryErr)
			}
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	for _, mutation := range patch.Mutations {
		s.noteFavoriteSticker(mutation.Index, mutation.Value.GetStickerAction(), time.Now().UnixMilli())
	}
	writeJSON(w, http.StatusOK, rpc.FavoriteStickersResponse{Count: len(patch.Mutations), Favorite: request.Favorite})
}
