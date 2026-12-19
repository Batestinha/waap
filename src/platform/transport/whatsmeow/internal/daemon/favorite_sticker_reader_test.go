package daemon

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestFavoriteStickerReadIndexTracksAccountUpdates(t *testing.T) {
	server := NewServer(Config{})
	hash := base64.StdEncoding.EncodeToString(make([]byte, 32))
	index := []string{appstate.IndexFavoriteSticker, hash}
	action := &waSyncAction.StickerAction{IsFavorite: proto.Bool(true), DirectPath: proto.String("private-reference"), MediaKey: []byte("private-key")}
	server.noteFavoriteSticker(index, action, 1)
	id := strings.Repeat("0", 64)
	if len(server.favoriteStickers) != 1 || server.favoriteStickers[id].action == action {
		t.Fatal("favourite metadata must be cloned and keyed by opaque file digest")
	}
	action.IsFavorite = proto.Bool(false)
	if !server.favoriteStickers[id].action.GetIsFavorite() {
		t.Fatal("incoming mutation changed retained state")
	}
	server.noteFavoriteSticker(index, action, 1)
	if len(server.favoriteStickers) != 0 {
		t.Fatal("unfavourited sticker retained")
	}
	server.noteFavoriteSticker([]string{appstate.IndexFavoriteSticker, "not-a-digest"}, action, 1)
	if len(server.favoriteStickers) != 0 {
		t.Fatal("invalid sticker index accepted")
	}
}

func TestFavoriteStickerListReturnsNewestAppStateFirst(t *testing.T) {
	s := NewServer(Config{})
	s.client = &whatsmeow.Client{}
	s.favoriteStickersLoaded = true
	action := &waSyncAction.StickerAction{IsFavorite: proto.Bool(true)}
	older := bytes.Repeat([]byte{1}, 32)
	newer := bytes.Repeat([]byte{2}, 32)
	s.noteFavoriteSticker([]string{appstate.IndexFavoriteSticker, base64.StdEncoding.EncodeToString(older)}, action, 100)
	s.noteFavoriteSticker([]string{appstate.IndexFavoriteSticker, base64.StdEncoding.EncodeToString(newer)}, action, 200)
	w := httptest.NewRecorder()
	s.handleFavoriteStickerList(w, httptest.NewRequest(http.MethodGet, "/v1/stickers/favorites", nil))
	var page struct{ Items []struct{ ID string } }
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusOK || len(page.Items) != 2 || page.Items[0].ID != hex.EncodeToString(newer) ||
		page.Items[1].ID != hex.EncodeToString(older) {
		t.Fatalf("unexpected favorites response: %s", w.Body)
	}
}

func TestPrivateQuoteAllowsOnlyOriginalGroupSender(t *testing.T) {
	server := NewServer(Config{})
	source, err := parseSerializedMessageID("false_123@g.us_stanza_456@lid")
	if err != nil {
		t.Fatal(err)
	}
	author, _ := parseJID("456@lid")
	other, _ := parseJID("789@lid")
	group, _ := parseJID("789@g.us")
	if !server.privateQuoteDestinationMatches(source, author) {
		t.Fatal("reply privately to original sender rejected")
	}
	if server.privateQuoteDestinationMatches(source, other) || server.privateQuoteDestinationMatches(source, group) {
		t.Fatal("cross-chat quote escaped sender constraint")
	}
	source.fromMe = true
	if server.privateQuoteDestinationMatches(source, author) {
		t.Fatal("own group message treated as an incoming private-reply target")
	}
}

func TestVerifiedRecoveryCompletesFavouriteHydration(t *testing.T) {
	server := NewServer(Config{})
	server.noteAppStateSync(&events.AppStateSyncComplete{Name: appstate.WAPatchRegularLow, Version: 64, Recovery: true})
	if !server.favoriteStickersLoaded {
		t.Fatal("verified recovery left favourites unavailable")
	}
}
