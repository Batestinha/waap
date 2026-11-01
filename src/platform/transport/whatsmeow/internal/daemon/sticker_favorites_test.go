package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
)

func TestBuildFavoriteStickersPatchIndexesBySHA256AndUploadsEachSticker(t *testing.T) {
	still, animated := fixture(t, "still-lossless.webp"), fixture(t, "animated.webp")
	var uploads []whatsmeow.MediaType
	patch, err := buildFavoriteStickersPatch(context.Background(), func(_ context.Context, data []byte, mediaType whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		uploads = append(uploads, mediaType)
		return whatsmeow.UploadResponse{URL: "https://mmg.example/s", DirectPath: "/s", MediaKey: []byte("key"), FileEncSHA256: []byte("enc"), FileLength: uint64(len(data))}, nil
	}, []favoriteStickerInput{{Data: still}, {Data: animated}}, true)
	if err != nil {
		t.Fatal(err)
	}
	if patch.Type != appstate.WAPatchRegularLow || len(patch.Mutations) != 2 || len(uploads) != 2 || uploads[0] != whatsmeow.MediaImage {
		t.Fatalf("unexpected patch %+v uploads %v", patch, uploads)
	}
	digest := sha256.Sum256(still)
	mutation := patch.Mutations[0]
	if mutation.Version != 7 || len(mutation.Index) != 2 || mutation.Index[0] != "favoriteSticker" ||
		mutation.Index[1] != base64.StdEncoding.EncodeToString(digest[:]) {
		t.Fatalf("unexpected mutation index/version %+v", mutation)
	}
	action := mutation.Value.GetStickerAction()
	if !action.GetIsFavorite() || action.GetMimetype() != "image/webp" || action.GetDirectPath() != "/s" ||
		action.GetFileLength() != uint64(len(still)) || action.GetWidth() != 64 || action.GetHeight() != 64 || action.GetIsLottie() {
		t.Fatalf("unexpected sticker action %+v", action)
	}
}

func TestBuildFavoriteStickersPatchCanUnfavorite(t *testing.T) {
	patch, err := buildFavoriteStickersPatch(context.Background(), func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		return whatsmeow.UploadResponse{}, nil
	}, []favoriteStickerInput{{Data: fixture(t, "still-lossless.webp")}}, false)
	if err != nil || patch.Mutations[0].Value.GetStickerAction().GetIsFavorite() {
		t.Fatalf("expected an unfavourite mutation, got %+v %v", patch, err)
	}
	if patch.Mutations[0].Value.GetStickerAction().IsFavorite == nil {
		t.Fatal("isFavorite must be set explicitly to false")
	}
}

func TestBuildFavoriteStickersPatchRejectsBadInputBeforeUploading(t *testing.T) {
	uploads := 0
	upload := func(context.Context, []byte, whatsmeow.MediaType) (whatsmeow.UploadResponse, error) {
		uploads++
		return whatsmeow.UploadResponse{}, nil
	}
	if _, err := buildFavoriteStickersPatch(context.Background(), upload, nil, true); err == nil {
		t.Fatal("expected empty rejection")
	}
	tooMany := make([]favoriteStickerInput, maxFavoriteStickersPerPatch+1)
	if _, err := buildFavoriteStickersPatch(context.Background(), upload, tooMany, true); err == nil {
		t.Fatal("expected too-many rejection")
	}
	if _, err := buildFavoriteStickersPatch(context.Background(), upload, []favoriteStickerInput{{Data: []byte("not a webp at all, but long enough")}}, true); !errors.Is(err, errNotWebP) {
		t.Fatalf("expected errNotWebP, got %v", err)
	}
	if uploads != 0 {
		t.Fatalf("rejected input must not upload, got %d", uploads)
	}
}
