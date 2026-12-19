package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func TestChatContentMessageBuildsLocationsAndContactCards(t *testing.T) {
	latitude, longitude := 38.7223, -9.1393
	message, err := chatContentMessage(chatOperationRequest{Kind: "location", Latitude: &latitude, Longitude: &longitude, Name: " Sintra ", Address: ""})
	if err != nil || message.GetLocationMessage().GetName() != "Sintra" || message.GetLocationMessage().Address != nil ||
		message.GetLocationMessage().GetDegreesLatitude() != latitude {
		t.Fatalf("location = %+v, %v", message, err)
	}
	outside := 91.0
	if _, err := chatContentMessage(chatOperationRequest{Kind: "location", Latitude: &outside, Longitude: &longitude}); err == nil {
		t.Fatal("a latitude outside the globe must be refused")
	}
	card := "BEGIN:VCARD\r\nVERSION:3.0\r\nFN;CHARSET=UTF-8:Ana Lima\r\nTEL;type=CELL:+351900000000\r\nEND:VCARD"
	single, err := chatContentMessage(chatOperationRequest{Kind: "contacts", VCards: []string{card}})
	if err != nil || single.GetContactMessage().GetDisplayName() != "Ana Lima" || single.GetContactMessage().GetVcard() != card {
		t.Fatalf("single contact = %+v, %v", single, err)
	}
	several, err := chatContentMessage(chatOperationRequest{Kind: "contacts", VCards: []string{card, card}})
	if err != nil || len(several.GetContactsArrayMessage().GetContacts()) != 2 || several.GetContactsArrayMessage().GetDisplayName() != "2 contacts" {
		t.Fatalf("contact array = %+v, %v", several, err)
	}
	if _, err := chatContentMessage(chatOperationRequest{Kind: "contacts", VCards: []string{"BEGIN:VCARD\nEND:VCARD"}}); err == nil {
		t.Fatal("a vCard without a formatted name must be refused")
	}
}

func TestChatContentCarriesTheQuoteOnEveryKind(t *testing.T) {
	info := &waE2E.ContextInfo{StanzaID: proto.String("3EB0ASKED")}
	card := "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ana Lima\r\nTEL;type=CELL:+351900000000\r\nEND:VCARD"
	latitude, longitude := 38.7223, -9.1393
	for name, request := range map[string]chatOperationRequest{
		"location": {Kind: "location", Latitude: &latitude, Longitude: &longitude},
		"contact":  {Kind: "contacts", VCards: []string{card}},
		"contacts": {Kind: "contacts", VCards: []string{card, card}},
	} {
		message, err := chatContentMessage(request)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		setChatContentContext(message, info)
		quoted := message.GetLocationMessage().GetContextInfo().GetStanzaID() + message.GetContactMessage().GetContextInfo().GetStanzaID() +
			message.GetContactsArrayMessage().GetContextInfo().GetStanzaID()
		if quoted != "3EB0ASKED" {
			t.Fatalf("%s: quote = %q", name, quoted)
		}
	}
}

func TestSendChatContentRefusesAnUnavailableRequiredQuoteBeforeSending(t *testing.T) {
	server := NewServer(Config{})
	server.client = &whatsmeow.Client{}
	sent := false
	server.textSendMutation = func(context.Context, *whatsmeow.Client, types.JID, *waE2E.Message, whatsmeow.SendRequestExtra) (whatsmeow.SendResponse, error) {
		sent = true
		return whatsmeow.SendResponse{ID: "3EB0CONTACT"}, nil
	}
	card := "BEGIN:VCARD\nVERSION:3.0\nFN:Ana Lima\nTEL;type=CELL:+351900000000\nEND:VCARD"
	body, _ := json.Marshal(map[string]any{"chatId": "120363000000000001@g.us", "kind": "contacts", "vcards": []string{card},
		"quotedMessageId": "false_120363000000000001@g.us_3EB0ASKED_351900000001@s.whatsapp.net", "quoteRequired": true})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/v1/chats/operate", bytes.NewReader(body)))
	if recorder.Code != http.StatusBadRequest || sent {
		t.Fatalf("status = %d, sent = %v; body = %s", recorder.Code, sent, recorder.Body.String())
	}
}

func TestMessageAppStateIndexNamesTheGroupSenderOnly(t *testing.T) {
	group := types.NewJID("120363429396203662", types.GroupServer)
	member := types.NewJID("200000000000001", types.HiddenUserServer)
	peer := types.NewJID("200000000000002", types.HiddenUserServer)
	for name, testCase := range map[string]struct {
		target parsedSerializedMessageID
		want   string
	}{
		"group, received": {parsedSerializedMessageID{chat: group, stanzaID: "A", sender: member}, "star|" + group.String() + "|A|0|" + member.String()},
		"group, own":      {parsedSerializedMessageID{fromMe: true, chat: group, stanzaID: "B", sender: member}, "star|" + group.String() + "|B|1|0"},
		"private":         {parsedSerializedMessageID{chat: peer, stanzaID: "C"}, "star|" + peer.String() + "|C|0|0"},
	} {
		address := testCase.target.chat
		if got := strings.Join(messageAppStateIndex(appstate.IndexStar, address, testCase.target), "|"); got != testCase.want {
			t.Fatalf("%s: index = %s, want %s", name, got, testCase.want)
		}
	}
}

func TestForwardableMessageMarksForwardsAndRefusesProtocolContent(t *testing.T) {
	text, err := forwardableMessage(&waE2E.Message{Conversation: proto.String("hello")})
	if err != nil || text.GetExtendedTextMessage().GetText() != "hello" || !text.GetExtendedTextMessage().GetContextInfo().GetIsForwarded() ||
		text.GetExtendedTextMessage().GetContextInfo().GetForwardingScore() != 1 || text.Conversation != nil {
		t.Fatalf("forwarded text = %+v, %v", text, err)
	}
	image := &waE2E.Message{
		EphemeralMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
			DirectPath:  proto.String("/v/t62/x"),
			ContextInfo: &waE2E.ContextInfo{ForwardingScore: proto.Uint32(4), StanzaID: proto.String("quoted"), MentionedJID: []string{"x@lid"}},
		}}},
		MessageContextInfo: &waE2E.MessageContextInfo{MessageSecret: []byte("secret")},
	}
	forwarded, err := forwardableMessage(image)
	if err != nil {
		t.Fatalf("forward image: %v", err)
	}
	info := forwarded.GetImageMessage().GetContextInfo()
	if forwarded.GetImageMessage().GetDirectPath() != "/v/t62/x" || info.GetForwardingScore() != 5 || info.GetStanzaID() != "" ||
		len(info.GetMentionedJID()) != 0 || forwarded.MessageContextInfo != nil {
		t.Fatalf("forwarded image = %+v", forwarded)
	}
	if image.GetEphemeralMessage().GetMessage().GetImageMessage().GetContextInfo().GetForwardingScore() != 4 {
		t.Fatal("forwarding must not change the journal's copy")
	}
	for name, message := range map[string]*waE2E.Message{
		"reaction":  {ReactionMessage: &waE2E.ReactionMessage{}},
		"view once": {ViewOnceMessage: &waE2E.FutureProofMessage{Message: &waE2E.Message{ImageMessage: &waE2E.ImageMessage{}}}},
		"event":     {EventMessage: &waE2E.EventMessage{}},
	} {
		if _, err := forwardableMessage(message); err == nil {
			t.Fatalf("%s must not be forwardable", name)
		}
	}
}

func TestReceiptLedgerReportsRecipientsAndImpliesDelivery(t *testing.T) {
	var ledger messageReceiptLedger
	group := types.NewJID("120363429396203662", types.GroupServer)
	reader := types.NewJID("200000000000001", types.HiddenUserServer)
	other := types.NewJID("351900000001", types.DefaultUserServer)
	at := time.Unix(1_775_000_000, 0)
	ledger.note(&events.Receipt{MessageSource: types.MessageSource{Chat: group, Sender: reader}, MessageIDs: []types.MessageID{"M"}, Timestamp: at, Type: types.ReceiptTypeRead})
	ledger.note(&events.Receipt{MessageSource: types.MessageSource{Chat: group, Sender: other}, MessageIDs: []types.MessageID{"M"}, Timestamp: at.Add(time.Second), Type: types.ReceiptTypeDelivered})
	ledger.note(&events.Receipt{MessageSource: types.MessageSource{Chat: group, Sender: reader, IsFromMe: true}, MessageIDs: []types.MessageID{"M"}, Timestamp: at, Type: types.ReceiptTypePlayed})
	info := ledger.info("M")
	delivery := info["delivery"].([]messageReceiptRow)
	read := info["read"].([]messageReceiptRow)
	if len(delivery) != 2 || delivery[0].Wid != reader.String() || delivery[1].Wid != "351900000001@c.us" || len(read) != 1 ||
		len(info["played"].([]messageReceiptRow)) != 0 || info["complete"] != false {
		t.Fatalf("info = %+v", info)
	}
	for i := range maxMessageReceiptMessages + 1 {
		ledger.note(&events.Receipt{MessageSource: types.MessageSource{Chat: group, Sender: reader},
			MessageIDs: []types.MessageID{types.MessageID(fmt.Sprintf("N%d", i))}, Timestamp: at, Type: types.ReceiptTypeDelivered})
	}
	if len(ledger.entries) != maxMessageReceiptMessages || len(ledger.info("M")["delivery"].([]messageReceiptRow)) != 0 {
		t.Fatalf("the ledger must stay bounded: %d entries", len(ledger.entries))
	}
}

func TestEventMessageValidatesAndCarriesEditableDetails(t *testing.T) {
	server := &Server{}
	reminder := int64(3600)
	event, err := server.eventMessage(context.Background(), nil, eventDetailsRequest{
		Title: " Climb ", StartsAt: "2026-12-20T09:00:00Z", EndsAt: "2026-12-20T12:00:00Z", Location: "Sintra",
		ReminderOffsetSeconds: &reminder,
	}, nil, "")
	if err != nil || event.GetName() != "Climb" || event.GetLocation().GetName() != "Sintra" || !event.GetHasReminder() ||
		event.GetReminderOffsetSec() != 3600 || event.GetExtraGuestsAllowed() || event.GetIsCanceled() || event.GetJoinLink() != "" {
		t.Fatalf("event = %+v, %v", event, err)
	}
	previous := &waE2E.EventMessage{JoinLink: proto.String(callLinkPrefix + "video/abc"), ExtraGuestsAllowed: proto.Bool(true),
		HasReminder: proto.Bool(true), ReminderOffsetSec: proto.Int64(900)}
	edited, err := server.eventMessage(context.Background(), nil, eventDetailsRequest{Title: "Climb", StartsAt: "2026-12-21T09:00:00Z"}, previous, "")
	if err != nil || edited.GetJoinLink() != previous.GetJoinLink() || !edited.GetExtraGuestsAllowed() || edited.GetReminderOffsetSec() != 900 {
		t.Fatalf("edited = %+v, %v", edited, err)
	}
	none := "none"
	removed, err := server.eventMessage(context.Background(), nil, eventDetailsRequest{Title: "Climb", StartsAt: "2026-12-21T09:00:00Z", Call: &none}, previous, "")
	if err != nil || removed.JoinLink != nil {
		t.Fatalf("an edit without a call must drop the link: %+v, %v", removed, err)
	}
	tooEarly := int64(maxEventReminderOffsetSeconds + 1)
	for name, request := range map[string]eventDetailsRequest{
		"no title":     {StartsAt: "2026-12-20T09:00:00Z"},
		"no start":     {Title: "Climb"},
		"ends first":   {Title: "Climb", StartsAt: "2026-12-20T09:00:00Z", EndsAt: "2026-12-20T08:00:00Z"},
		"reminder":     {Title: "Climb", StartsAt: "2026-12-20T09:00:00Z", ReminderOffsetSeconds: &tooEarly},
		"unknown call": {Title: "Climb", StartsAt: "2026-12-20T09:00:00Z", Call: proto.String("phone")},
	} {
		if _, err := server.eventMessage(context.Background(), nil, request, nil, ""); err == nil {
			t.Fatalf("%s must be refused", name)
		}
	}
}

func TestCallLinkMediaAndCarouselButtons(t *testing.T) {
	if callLinkMedia(callLinkPrefix+"voice/t") != "voice" || callLinkMedia(callLinkPrefix+"video/t") != "video" || callLinkMedia("https://example.com/video/t") != "" {
		t.Fatal("call link media")
	}
	button, err := carouselQuickReply("w1", "Sintra")
	if err != nil || button.GetName() != "quick_reply" || button.GetButtonParamsJSON() != `{"display_text":"Sintra","id":"w1"}` {
		t.Fatalf("button = %+v, %v", button, err)
	}
	if _, err := carouselQuickReply("", "Sintra"); err == nil {
		t.Fatal("a button without an ID must be refused")
	}
}

func TestStatusAudienceModeNamesWABPModes(t *testing.T) {
	if statusAudienceMode(types.StatusPrivacyTypeWhitelist) != "allow-list" || statusAudienceMode(types.StatusPrivacyTypeBlacklist) != "deny-list" ||
		statusAudienceMode(types.StatusPrivacyTypeContacts) != "contact" {
		t.Fatal("status audience modes")
	}
}

func TestVCardDisplayNameReadsTheFormattedName(t *testing.T) {
	if got := vCardDisplayName("BEGIN:VCARD\nN:Lima;Ana\nfn:Ana Lima\nEND:VCARD"); got != "Ana Lima" {
		t.Fatalf("name = %q", got)
	}
}

func TestVCardFormattedNameUnescapesWhatsAppPresentation(t *testing.T) {
	card := "BEGIN:VCARD\r\nVERSION:3.0\r\n" + `FN:Rita\, Alves\; Jr.\\norte\nAmiga` +
		"\r\nTEL;TYPE=CELL;waid=351910000201:+351910000201\r\nEND:VCARD"
	message, err := chatContentMessage(chatOperationRequest{Kind: "contacts", VCards: []string{card}})
	if err != nil {
		t.Fatal(err)
	}
	contact := message.GetContactMessage()
	if contact.GetDisplayName() != "Rita, Alves; Jr.\\norte\nAmiga" || contact.GetVcard() != card {
		t.Fatalf("contact = %v", contact)
	}
}
