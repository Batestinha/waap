package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"go.mau.fi/whatsmeow/util/cbcutil"
	"go.mau.fi/whatsmeow/util/hkdfutil"
	"google.golang.org/protobuf/proto"
)

func TestUnpackStickerPackKeepsOrderAndStoresDuplicatesOnce(t *testing.T) {
	input := packInput(t, "still-lossy-alpha.webp", "animated.webp", "still-lossy-alpha.webp")
	archive, err := buildStickerPackArchive(input)
	if err != nil {
		t.Fatal(err)
	}
	files, err := unpackStickerPackZip(archive.Zip, archive.Stickers)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 {
		t.Fatalf("stored %d sticker files, want 2 unique hashes", len(files))
	}
	if files[0].Filename != archive.Stickers[0].GetFileName() || files[1].Filename != archive.Stickers[1].GetFileName() {
		t.Fatalf("order = %#v", files)
	}
	first, err := base64.StdEncoding.DecodeString(files[0].DataBase64)
	if err != nil {
		t.Fatal(err)
	}
	second, err := base64.StdEncoding.DecodeString(files[1].DataBase64)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, input.Stickers[0].Data) || !bytes.Equal(second, input.Stickers[1].Data) {
		t.Fatal("unpacked bytes differ from the pack input")
	}
	matches, err := filepath.Glob(filepath.Join(os.TempDir(), "wabp-sticker-pack-*.zip"))
	if err != nil {
		t.Fatal(err)
	}
	if len(matches) != 0 {
		t.Fatalf("zip left behind: %v", matches)
	}
}

func TestStickerPackThumbnailUsesPackMediaKey(t *testing.T) {
	mediaKey := bytes.Repeat([]byte{0x42}, 32)
	plain := []byte{0xFF, 0xD8, 0xFF, 0xD9}
	expanded := hkdfutil.SHA256(mediaKey, nil, []byte(whatsmeow.MediaStickerPackThumbnail), 112)
	encrypted, err := cbcutil.Encrypt(expanded[16:48], expanded[:16], plain)
	if err != nil {
		t.Fatal(err)
	}
	decrypted, err := cbcutil.Decrypt(expanded[16:48], expanded[:16], encrypted)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decrypted, plain) {
		t.Fatal("thumbnail ciphertext does not decrypt with the pack media key")
	}

	archive, err := buildStickerPackArchive(packInput(t, "still-lossless.webp"))
	if err != nil {
		t.Fatal(err)
	}
	pack := &waE2E.StickerPackMessage{
		Name:                proto.String("Sticker Thief"),
		DirectPath:          proto.String("/pack"),
		MediaKey:            mediaKey,
		ThumbnailDirectPath: proto.String("/thumb"),
		ThumbnailEncSHA256:  bytes.Repeat([]byte{0x01}, 32),
		ThumbnailSHA256:     bytes.Repeat([]byte{0x02}, 32),
		Stickers:            archive.Stickers,
	}
	fetcher := &fakeStickerPackDownloader{zip: archive.Zip, thumbnail: plain}
	response := downloadStickerPack(context.Background(), fetcher, pack)
	if !response.Found || len(response.Files) != 2 {
		t.Fatalf("response = %#v", response)
	}
	if response.Files[0].Role != "thumbnail" || response.Files[0].Filename != stickerPackThumbnailFileName {
		t.Fatalf("thumbnail = %#v", response.Files[0])
	}
	gotThumb, err := base64.StdEncoding.DecodeString(response.Files[0].DataBase64)
	if err != nil || !bytes.Equal(gotThumb, plain) {
		t.Fatalf("thumbnail bytes = %d %v", len(gotThumb), err)
	}
	if !bytes.Equal(fetcher.thumbKey, mediaKey) || fetcher.thumbType != whatsmeow.MediaStickerPackThumbnail {
		t.Fatalf("thumbnail download key/type = %x %q", fetcher.thumbKey, fetcher.thumbType)
	}
	if response.Files[1].Role != "sticker" {
		t.Fatalf("sticker = %#v", response.Files[1])
	}
}

func TestMissingStickerPackPathTriesCatalogAndFailedFetchKeepsName(t *testing.T) {
	webp := fixture(t, "still-lossless.webp")
	digest := sha256.Sum256(webp)
	fileName := strings.ReplaceAll(base64.StdEncoding.EncodeToString(digest[:]), "/", "-") + ".webp"
	pack := &waE2E.StickerPackMessage{
		StickerPackID: proto.String("catalog-pack"),
		Name:          proto.String("Catalog"),
		Publisher:     proto.String("Topo & Maré"),
		Stickers: []*waE2E.StickerPackMessage_Sticker{{
			FileName: proto.String(fileName),
			Emojis:   []string{"🌲"},
		}},
	}
	item := &types.StickerPackItem{DirectPath: "/catalog-sticker", MimeType: "image/webp"}
	fetcher := &fakeStickerPackDownloader{
		catalog:   &types.StickerPack{Stickers: []*types.StickerPackItem{item}},
		itemBytes: map[string][]byte{"/catalog-sticker": webp},
	}
	response := downloadStickerPack(context.Background(), fetcher, pack)
	if fetcher.catalogCalls != 1 || !response.Found || len(response.Files) != 1 || response.Files[0].Filename != fileName {
		t.Fatalf("catalog response calls=%d %#v", fetcher.catalogCalls, response)
	}

	failed := &fakeStickerPackDownloader{catalogErr: os.ErrNotExist}
	failedResponse := downloadStickerPack(context.Background(), failed, pack)
	if failed.catalogCalls != 1 || failedResponse.Found {
		t.Fatalf("failed fetch = %#v calls=%d", failedResponse, failed.catalogCalls)
	}
	payload := archiveCardPayload(&waE2E.Message{StickerPackMessage: pack})
	if payload == nil || payload.Kind != "sticker_pack" || payload.StickerPack.Name != "Catalog" {
		t.Fatalf("name card = %#v", payload)
	}
}

func TestArchiveCardsClassifyDroppedBubbles(t *testing.T) {
	ptv := &waE2E.VideoMessage{Mimetype: proto.String("video/mp4"), Caption: proto.String("note"), DirectPath: proto.String("/ptv")}
	ptvMessage := &waE2E.Message{PtvMessage: ptv}
	if messageTypeForMessage(ptvMessage) != "video" || downloadableMessage(ptvMessage) != ptv {
		t.Fatalf("video note type=%s downloadable=%T", messageTypeForMessage(ptvMessage), downloadableMessage(ptvMessage))
	}
	if payload := archiveCardPayload(ptvMessage); payload == nil || payload.Kind != "video_note" {
		t.Fatalf("video note payload = %#v", payload)
	}
	if messageBody(ptvMessage) != "note" {
		t.Fatalf("video note body = %q", messageBody(ptvMessage))
	}

	sticker := &waE2E.StickerMessage{Mimetype: proto.String("image/webp"), DirectPath: proto.String("/sticker")}
	lottie := &waE2E.Message{LottieStickerMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{StickerMessage: sticker}}}
	if messageTypeForMessage(lottie) != "sticker" || downloadableMessage(lottie) != sticker {
		t.Fatalf("lottie type=%s downloadable=%T", messageTypeForMessage(lottie), downloadableMessage(lottie))
	}

	buttons := &waE2E.Message{ButtonsMessage: &waE2E.ButtonsMessage{
		ContentText: proto.String("Pick one"),
		FooterText:  proto.String("footer"),
		Buttons: []*waE2E.ButtonsMessage_Button{{
			ButtonID:   proto.String("btn-secret"),
			ButtonText: &waE2E.ButtonsMessage_Button_ButtonText{DisplayText: proto.String("Yes")},
		}},
	}}
	list := &waE2E.Message{ListMessage: &waE2E.ListMessage{
		Title:       proto.String("Menu"),
		Description: proto.String("Choose"),
		Sections: []*waE2E.ListMessage_Section{{
			Rows: []*waE2E.ListMessage_Row{{
				Title: proto.String("Soup"),
				RowID: proto.String("row-secret"),
			}},
		}},
	}}
	invite := &waE2E.Message{GroupInviteMessage: &waE2E.GroupInviteMessage{
		GroupName:     proto.String("Sunday walk"),
		Caption:       proto.String("come along"),
		InviteCode:    proto.String("INVITECODE123"),
		GroupJID:      proto.String("120363@g.us"),
		JPEGThumbnail: []byte{0xFF, 0xD8, 0xFF, 0x00},
	}}
	call := &waE2E.Message{CallLogMesssage: &waE2E.CallLogMessage{
		IsVideo:      proto.Bool(true),
		CallOutcome:  waE2E.CallLogMessage_MISSED.Enum(),
		DurationSecs: proto.Int64(12),
		Participants: []*waE2E.CallLogMessage_CallParticipant{{
			JID: proto.String("15551212@s.whatsapp.net"),
		}},
	}}
	product := &waE2E.Message{ProductMessage: &waE2E.ProductMessage{
		BusinessOwnerJID: proto.String("15550001111@s.whatsapp.net"),
		Product: &waE2E.ProductMessage_ProductSnapshot{
			Title:           proto.String("Rope"),
			Description:     proto.String("30 m"),
			CurrencyCode:    proto.String("EUR"),
			PriceAmount1000: proto.Int64(1990),
			URL:             proto.String("https://checkout.example/secret"),
			ProductImage:    &waE2E.ImageMessage{Mimetype: proto.String("image/jpeg"), DirectPath: proto.String("/product")},
		},
	}}
	order := &waE2E.Message{OrderMessage: &waE2E.OrderMessage{
		OrderTitle:        proto.String("Boots"),
		Token:             proto.String("order-token-secret"),
		SellerJID:         proto.String("15550001111@s.whatsapp.net"),
		ItemCount:         proto.Int32(2),
		TotalAmount1000:   proto.Int64(5000),
		TotalCurrencyCode: proto.String("EUR"),
	}}

	assertCardOmitsSecrets(t, buttons, "btn-secret")
	assertCardOmitsSecrets(t, list, "row-secret")
	assertCardOmitsSecrets(t, invite, "INVITECODE123", "120363@g.us")
	assertCardOmitsSecrets(t, call, "15551212@s.whatsapp.net")
	assertCardOmitsSecrets(t, product, "15550001111@s.whatsapp.net", "https://checkout.example/secret")
	assertCardOmitsSecrets(t, order, "order-token-secret", "15550001111@s.whatsapp.net")

	if messageTypeForMessage(buttons) != "buttons" || messageBody(buttons) != "Pick one" {
		t.Fatalf("buttons = %s %q", messageTypeForMessage(buttons), messageBody(buttons))
	}
	if labels := archiveCardPayload(buttons).Prompt.Options; len(labels) != 1 || labels[0] != "Yes" {
		t.Fatalf("button labels = %#v", labels)
	}
	if labels := archiveCardPayload(list).Prompt.Options; len(labels) != 1 || labels[0] != "Soup" {
		t.Fatalf("list labels = %#v", labels)
	}
	if invitePayload := archiveCardPayload(invite).GroupInvite; invitePayload.GroupName != "Sunday walk" || invitePayload.ThumbnailFileName != stickerPackThumbnailFileName {
		t.Fatalf("invite = %#v", invitePayload)
	}
	if !messageHasInlineCardJPEG(invite) {
		t.Fatal("invite thumbnail was not kept")
	}
	if body := messageBody(call); !strings.Contains(body, "Video call") || !strings.Contains(body, "missed") {
		t.Fatalf("call body = %q", body)
	}
	if price := archiveCardPayload(product).Product.Price; price != "1.99 EUR" {
		t.Fatalf("price = %q", price)
	}
	image := product.GetProductMessage().GetProduct().GetProductImage()
	if downloadableMessage(product) != image {
		t.Fatalf("product image downloadable = %T", downloadableMessage(product))
	}
	if archiveCardPayload(order).Order.ItemCount != 2 || archiveCardPayload(order).Order.Price != "5 EUR" {
		t.Fatalf("order = %#v", archiveCardPayload(order).Order)
	}

	pack := &waE2E.Message{StickerPackMessage: &waE2E.StickerPackMessage{
		Name:            proto.String("Sticker Thief"),
		PackDescription: proto.String("do not use as the body"),
		Caption:         proto.String("look"),
	}}
	if messageBody(pack) != "look" || messageTypeForMessage(pack) != "sticker_pack" {
		t.Fatalf("pack body/type = %q %s", messageBody(pack), messageTypeForMessage(pack))
	}
	event := &events.Message{
		Info: types.MessageInfo{
			MessageSource: types.MessageSource{Chat: types.NewJID("group", types.GroupServer), Sender: types.NewJID("alice", types.DefaultUserServer), IsGroup: true},
			ID:            "pack-1",
			Timestamp:     time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC),
		},
		Message: pack.StickerPackMessage.GetContextInfo().GetQuotedMessage(),
	}
	event.Message = pack
	got := normalizeMessage(event, false, "351999000101@s.whatsapp.net", nil)
	if !got.HasMedia || got.Media != nil || got.Body != "look" || got.Payload == nil || got.Payload.StickerPack.Name != "Sticker Thief" {
		t.Fatalf("normalized pack = %#v", got)
	}
}

func assertCardOmitsSecrets(t *testing.T, message *waE2E.Message, secrets ...string) {
	t.Helper()
	payload := archiveCardPayload(message)
	if payload == nil {
		t.Fatal("missing card payload")
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded) + "\n" + messageBody(message)
	for _, secret := range secrets {
		if strings.Contains(text, secret) {
			t.Fatalf("card leaked %q in %s", secret, text)
		}
	}
}

type fakeStickerPackDownloader struct {
	zip          []byte
	thumbnail    []byte
	thumbKey     []byte
	thumbType    whatsmeow.MediaType
	catalog      *types.StickerPack
	catalogErr   error
	catalogCalls int
	itemBytes    map[string][]byte
}

func (f *fakeStickerPackDownloader) Download(_ context.Context, msg whatsmeow.DownloadableMessage) ([]byte, error) {
	switch typed := msg.(type) {
	case *waE2E.StickerPackMessage:
		if typed.GetDirectPath() == "" {
			return nil, whatsmeow.ErrNoURLPresent
		}
		return f.zip, nil
	case *types.StickerPackItem:
		data, ok := f.itemBytes[typed.DirectPath]
		if !ok {
			return nil, whatsmeow.ErrNoURLPresent
		}
		return data, nil
	default:
		return nil, whatsmeow.ErrNothingDownloadableFound
	}
}

func (f *fakeStickerPackDownloader) DownloadMediaWithPath(_ context.Context, _ string, _, _, mediaKey []byte, mediaType whatsmeow.MediaType, _ string, _ bool) ([]byte, error) {
	f.thumbKey = append([]byte(nil), mediaKey...)
	f.thumbType = mediaType
	return f.thumbnail, nil
}

func (f *fakeStickerPackDownloader) FetchStickerPack(context.Context, string) (*types.StickerPack, error) {
	f.catalogCalls++
	if f.catalogErr != nil {
		return nil, f.catalogErr
	}
	return f.catalog, nil
}
