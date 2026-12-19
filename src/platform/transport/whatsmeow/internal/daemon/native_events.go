package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"go.mau.fi/whatsmeow"
	waBinary "go.mau.fi/whatsmeow/binary"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// WhatsApp events (calendar invitations) and image carousels, sent from the native socket.
// WhatsApp Web sent these before; the wire details follow WhatsApp Web's stanzas: an
// event goes out as stanza type "event" (vendored patch 0015), RSVPs and creator edits are
// encrypted under the event's message secret, and a carousel carries a "mixed" biz node.

var reservedStanzaID = regexp.MustCompile(`^3EB0[0-9A-F]{18}$`)

const (
	maxEventReminderOffsetSeconds = 7 * 24 * 60 * 60
	callLinkPrefix                = "https://call.whatsapp.com/"
)

type eventDetailsRequest struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	Location    string `json:"location"`
	StartsAt    string `json:"startsAt"`
	EndsAt      string `json:"endsAt"`
	// Call is "voice" or "video" for an event with a call link, "none" for none.
	// An edit without it keeps the event's current link.
	Call                  *string `json:"call"`
	ExtraGuestsAllowed    *bool   `json:"extraGuestsAllowed"`
	ReminderOffsetSeconds *int64  `json:"reminderOffsetSeconds"`
}

type sendEventRequest struct {
	ChatID         string `json:"chatId"`
	IdempotencyKey string `json:"idempotencyKey"`
	eventDetailsRequest
}

type eventSendResponse struct {
	rpc.OutboundSendResponse
	JoinLink string `json:"joinLink,omitempty"`
}

// sentEventStore keeps the details of events this account sent, so a later cancel can
// repeat them: WhatsApp replaces the whole event on every edit.
type sentEventStore interface {
	SaveSentEvent(ctx context.Context, accountID, chatID, stanzaID string, event []byte) error
	ReadSentEvent(ctx context.Context, accountID, stanzaID string) ([]byte, bool, error)
}

// sentImageStore keeps the media references of images this account sent, which carousel cards reuse as headers.
type sentImageStore interface {
	SaveSentImage(ctx context.Context, accountID, chatID, stanzaID string, image []byte) error
	ReadSentImage(ctx context.Context, accountID, stanzaID string) ([]byte, bool, error)
}

// carouselCardImage reduces an image message to what a carousel card header carries, or nil when it cannot head one.
func carouselCardImage(raw *waE2E.Message) *waE2E.ImageMessage {
	if raw.GetEphemeralMessage() != nil {
		raw = raw.GetEphemeralMessage().GetMessage()
	}
	image := raw.GetImageMessage()
	if image == nil || image.GetViewOnce() || image.GetDirectPath() == "" || len(image.GetMediaKey()) == 0 {
		return nil
	}
	card := proto.Clone(image).(*waE2E.ImageMessage)
	card.Caption = nil
	card.ContextInfo = nil
	return card
}

// observeSentImage keeps the media reference of an image this account just sent.
// A plugin's staged image must still head a carousel card after a restart empties the journal.
func (s *Server) observeSentImage(ctx context.Context, client *whatsmeow.Client, chat types.JID, stanzaID types.MessageID, message *waE2E.Message) {
	card := carouselCardImage(message)
	if card == nil || stanzaID == "" {
		return
	}
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return
	}
	store, ok := registry.(sentImageStore)
	if !ok {
		return
	}
	encoded, err := proto.Marshal(card)
	if err == nil {
		err = store.SaveSentImage(ctx, accountID, chat.String(), string(stanzaID), encoded)
	}
	if err != nil {
		client.Log.Warnf("Could not keep a sent image for carousel cards: %v", err)
	}
}

// sentImage returns a kept image this account sent, reduced to a card header.
func (s *Server) sentImage(ctx context.Context, stanzaID string) *waE2E.ImageMessage {
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return nil
	}
	store, ok := registry.(sentImageStore)
	if !ok {
		return nil
	}
	encoded, found, err := store.ReadSentImage(ctx, accountID, stanzaID)
	if err != nil || !found {
		return nil
	}
	var image waE2E.ImageMessage
	if proto.Unmarshal(encoded, &image) != nil {
		return nil
	}
	return carouselCardImage(&waE2E.Message{ImageMessage: &image})
}

func callLinkMedia(link string) string {
	switch {
	case strings.HasPrefix(link, callLinkPrefix+"voice/"):
		return "voice"
	case strings.HasPrefix(link, callLinkPrefix+"video/"):
		return "video"
	}
	return ""
}

// createCallLink asks WhatsApp for a call link that opens when the event starts.
func createCallLink(ctx context.Context, client *whatsmeow.Client, media string, start time.Time) (string, error) {
	wire := "audio"
	if media == "video" {
		wire = "video"
	}
	internals := client.DangerousInternals()
	id := internals.GenerateRequestID()
	waiter := internals.WaitResponse(id)
	err := internals.SendNode(ctx, waBinary.Node{
		Tag:   "call",
		Attrs: waBinary.Attrs{"id": id, "to": types.JID{Server: "call"}},
		Content: []waBinary.Node{{
			Tag:     "link_create",
			Attrs:   waBinary.Attrs{"media": wire},
			Content: []waBinary.Node{{Tag: "event", Attrs: waBinary.Attrs{"start_time": strconv.FormatInt(start.Unix(), 10)}}},
		}},
	})
	if err != nil {
		internals.CancelResponse(id, waiter)
		return "", err
	}
	timeout := time.NewTimer(30 * time.Second)
	defer timeout.Stop()
	select {
	case response := <-waiter:
		if response == nil {
			return "", errors.New("the connection closed before WhatsApp created the call link")
		}
		if response.AttrGetter().OptionalString("type") == "error" {
			return "", errors.New("WhatsApp refused to create a call link")
		}
		child, ok := response.GetOptionalChildByTag("link_create")
		token := ""
		if ok {
			token = child.AttrGetter().OptionalString("token")
		}
		if token == "" || strings.ContainsAny(token, "/?# ") {
			return "", errors.New("WhatsApp did not return a call link")
		}
		return callLinkPrefix + media + "/" + token, nil
	case <-ctx.Done():
		internals.CancelResponse(id, waiter)
		return "", ctx.Err()
	case <-timeout.C:
		internals.CancelResponse(id, waiter)
		return "", errors.New("timed out waiting for WhatsApp to create the call link")
	}
}

type eventRequestError struct{ message string }

func (e eventRequestError) Error() string { return e.message }

func invalidEvent(format string, args ...any) error {
	return eventRequestError{message: fmt.Sprintf(format, args...)}
}

// eventMessage builds the event a request describes. An edit passes the event it replaces:
// the call link, extra guests and reminder carry over unless the request sets them.
func (s *Server) eventMessage(ctx context.Context, client *whatsmeow.Client, request eventDetailsRequest, previous *waE2E.EventMessage, stanzaID string) (*waE2E.EventMessage, error) {
	title := strings.TrimSpace(request.Title)
	if title == "" || utf8.RuneCountInString(title) > 1000 {
		return nil, invalidEvent("an event title of up to 1000 characters is required")
	}
	if utf8.RuneCountInString(request.Description) > 5000 || utf8.RuneCountInString(request.Location) > 1000 {
		return nil, invalidEvent("the event description or location is too long")
	}
	start, err := time.Parse(time.RFC3339Nano, request.StartsAt)
	if err != nil {
		return nil, invalidEvent("a start time is required")
	}
	event := &waE2E.EventMessage{
		Name:       proto.String(title),
		StartTime:  proto.Int64(start.Unix()),
		IsCanceled: proto.Bool(false),
	}
	if request.EndsAt != "" {
		end, err := time.Parse(time.RFC3339Nano, request.EndsAt)
		if err != nil || !end.After(start) {
			return nil, invalidEvent("the event must end after it starts")
		}
		event.EndTime = proto.Int64(end.Unix())
	}
	if description := strings.TrimSpace(request.Description); description != "" {
		event.Description = proto.String(description)
	}
	if location := strings.TrimSpace(request.Location); location != "" {
		event.Location = &waE2E.LocationMessage{Name: proto.String(location)}
	}
	switch {
	case request.ExtraGuestsAllowed != nil:
		event.ExtraGuestsAllowed = proto.Bool(*request.ExtraGuestsAllowed)
	case previous != nil:
		event.ExtraGuestsAllowed = proto.Bool(previous.GetExtraGuestsAllowed())
	default:
		event.ExtraGuestsAllowed = proto.Bool(false)
	}
	switch {
	case request.ReminderOffsetSeconds != nil:
		if *request.ReminderOffsetSeconds < 0 || *request.ReminderOffsetSeconds > maxEventReminderOffsetSeconds {
			return nil, invalidEvent("the reminder must be between the start and seven days before it")
		}
		event.HasReminder = proto.Bool(true)
		event.ReminderOffsetSec = proto.Int64(*request.ReminderOffsetSeconds)
	case previous.GetHasReminder():
		event.HasReminder = proto.Bool(true)
		event.ReminderOffsetSec = proto.Int64(previous.GetReminderOffsetSec())
	}
	media := callLinkMedia(previous.GetJoinLink())
	if request.Call != nil {
		media = *request.Call
	}
	switch media {
	case "", "none":
	case "voice", "video":
		if media == callLinkMedia(previous.GetJoinLink()) {
			event.JoinLink = proto.String(previous.GetJoinLink())
			break
		}
		create := func(ctx context.Context) (string, error) { return createCallLink(ctx, client, media, start) }
		var link string
		var err error
		if stanzaID != "" {
			link, err = s.createEventCallLinkOnce(ctx, eventCallLinkKey{stanzaID: stanzaID}, media, start.Unix(), create)
		} else {
			link, err = create(ctx)
		}
		if err != nil {
			return nil, err
		}
		event.JoinLink = proto.String(link)
	default:
		return nil, invalidEvent("the event call must be voice, video or none")
	}
	return event, nil
}

func writeEventError(w http.ResponseWriter, err error) {
	var invalid eventRequestError
	switch {
	case errors.Is(err, errEventCallLinkUnresolved):
		writeCodedError(w, http.StatusConflict, "delivery_outcome_unknown", err.Error())
	case errors.As(err, &invalid):
		writeCodedError(w, http.StatusBadRequest, "event_invalid", invalid.message)
	case errors.Is(err, whatsmeow.ErrOriginalMessageSecretNotFound):
		writeCodedError(w, http.StatusConflict, "event_secret_unavailable",
			"This account does not hold the event's key, so it cannot answer or change the event.")
	default:
		writeSendError(w, err)
	}
}

func (s *Server) saveSentEvent(ctx context.Context, client *whatsmeow.Client, chat types.JID, stanzaID types.MessageID, event *waE2E.EventMessage) {
	registry, accountID, err := s.pollRegistryAndAccount()
	if err != nil {
		return
	}
	store, ok := registry.(sentEventStore)
	if !ok {
		return
	}
	encoded, err := proto.Marshal(event)
	if err == nil {
		err = store.SaveSentEvent(ctx, accountID, chat.String(), string(stanzaID), encoded)
	}
	if err != nil {
		client.Log.Warnf("Could not keep the details of a sent event: %v", err)
	}
}

// sentEvent finds the current details of an event this account sent.
func (s *Server) sentEvent(ctx context.Context, target parsedSerializedMessageID) *waE2E.EventMessage {
	if registry, accountID, err := s.pollRegistryAndAccount(); err == nil {
		if store, ok := registry.(sentEventStore); ok {
			if encoded, found, err := store.ReadSentEvent(ctx, accountID, target.stanzaID); err == nil && found {
				event := &waE2E.EventMessage{}
				if proto.Unmarshal(encoded, event) == nil {
					return event
				}
			}
		}
	}
	if entry, found := s.journalEntry(target); found {
		raw := entry.raw
		if raw.GetEphemeralMessage() != nil {
			raw = raw.GetEphemeralMessage().GetMessage()
		}
		if event := raw.GetEventMessage(); event != nil {
			return event
		}
	}
	return nil
}

func idempotentEventMessageSecret(chat types.JID, rawKey string) ([]byte, error) {
	key, err := normalizedIdempotencyKey(rawKey)
	if err != nil || key == "" {
		return nil, err
	}
	digest := sha256.Sum256([]byte("event-secret\x00" + chat.String() + "\x00" + key))
	return digest[:], nil
}

func (s *Server) handleSendEvent(w http.ResponseWriter, r *http.Request) {
	var request sendEventRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	if legacy := pnLookupJID(chat); !legacy.IsEmpty() {
		chat = legacy
	}
	chat = chat.ToNonAD()
	if chat.Server != types.GroupServer && chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer {
		writeCodedError(w, http.StatusBadRequest, "event_invalid", "Events are sent to a group or a contact.")
		return
	}
	ctx := r.Context()
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	event, err := s.eventMessage(ctx, client, request.eventDetailsRequest, nil, string(extra.ID))
	if err != nil {
		writeEventError(w, err)
		return
	}
	// RSVPs are encrypted under this secret; whatsmeow keeps it when the event is sent. A retried
	// send reuses the stanza ID, so it must reuse the secret too, as polls do.
	secret, err := idempotentEventMessageSecret(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if secret == nil {
		secret = make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			writeProviderError(w, err)
			return
		}
	}
	message := &waE2E.Message{EventMessage: event, MessageContextInfo: &waE2E.MessageContextInfo{MessageSecret: secret}}
	receipt, err := s.mutateTextSend(ctx, client, chat, message, extra)
	if err != nil {
		writeEventError(w, err)
		return
	}
	s.observeAcceptedNativePrompt(chat, receipt, message)
	s.saveSentEvent(ctx, client, chat, receipt.ID, event)
	writeJSON(w, http.StatusOK, eventSendResponse{OutboundSendResponse: s.outboundSendResponse(chat, receipt), JoinLink: event.GetJoinLink()})
}

// eventInfo is the message info whatsmeow's event helpers need for an event's serialized ID.
func (s *Server) eventInfo(ctx context.Context, client *whatsmeow.Client, raw string) (parsedSerializedMessageID, *types.MessageInfo, error) {
	parsed, err := parseSerializedMessageID(raw)
	if err != nil {
		return parsed, nil, invalidEvent("%s", err.Error())
	}
	chat := parsed.chat.ToNonAD()
	if legacy := pnLookupJID(chat); !legacy.IsEmpty() {
		chat = legacy
	}
	target, err := s.chatMessageTarget(ctx, client, chat, raw)
	if err != nil {
		return target, nil, invalidEvent("%s", err.Error())
	}
	info := &types.MessageInfo{ID: types.MessageID(target.stanzaID), MessageSource: types.MessageSource{
		Chat: target.chat, IsFromMe: target.fromMe, IsGroup: target.chat.Server == types.GroupServer,
	}}
	switch {
	case target.fromMe:
		info.Sender = client.Store.GetJID().ToNonAD()
		if target.sender.Server == types.HiddenUserServer {
			info.Sender = client.Store.GetLID().ToNonAD()
		}
	case info.IsGroup:
		info.Sender = target.sender.ToNonAD()
	default:
		info.Sender = target.chat
	}
	return target, info, nil
}

func (s *Server) handleEventResponse(w http.ResponseWriter, r *http.Request) {
	var request struct {
		MessageID       string `json:"messageId"`
		Response        string `json:"response"`
		ExtraGuestCount int32  `json:"extraGuestCount"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	answers := map[string]waE2E.EventResponseMessage_EventResponseType{
		"none": waE2E.EventResponseMessage_UNKNOWN, "going": waE2E.EventResponseMessage_GOING,
		"declined": waE2E.EventResponseMessage_NOT_GOING, "maybe": waE2E.EventResponseMessage_MAYBE,
	}
	answer, known := answers[request.Response]
	if !known || request.ExtraGuestCount < 0 || request.ExtraGuestCount > 100 {
		writeCodedError(w, http.StatusBadRequest, "event_invalid", "Choose going, maybe, declined or none.")
		return
	}
	ctx := r.Context()
	target, info, err := s.eventInfo(ctx, client, request.MessageID)
	if err != nil {
		writeEventError(w, err)
		return
	}
	response := &waE2E.EventResponseMessage{Response: answer.Enum(), TimestampMS: proto.Int64(time.Now().UnixMilli())}
	if request.ExtraGuestCount > 0 {
		response.ExtraGuestCount = proto.Int32(request.ExtraGuestCount)
	}
	encrypted, err := client.EncryptEventResponse(ctx, info, response)
	if err != nil {
		writeEventError(w, err)
		return
	}
	receipt, err := s.mutateTextSend(ctx, client, target.chat, &waE2E.Message{EncEventResponseMessage: encrypted}, whatsmeow.SendRequestExtra{})
	if err != nil {
		writeEventError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.outboundSendResponse(target.chat, receipt))
}

func (s *Server) handleEventEdit(w http.ResponseWriter, r *http.Request) {
	var request struct {
		MessageID string `json:"messageId"`
		Cancel    bool   `json:"cancel"`
		eventDetailsRequest
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	ctx := r.Context()
	target, info, err := s.eventInfo(ctx, client, request.MessageID)
	if err != nil {
		writeEventError(w, err)
		return
	}
	if !target.fromMe {
		writeCodedError(w, http.StatusForbidden, "event_not_own", "Only the account that created an event can change it.")
		return
	}
	previous := s.sentEvent(ctx, target)
	var event *waE2E.EventMessage
	if request.Cancel {
		if previous == nil {
			writeCodedError(w, http.StatusConflict, "event_details_unavailable",
				"The event's details are not known to the native session, so it cannot be cancelled here.")
			return
		}
		event = proto.Clone(previous).(*waE2E.EventMessage)
		event.IsCanceled = proto.Bool(true)
	} else if event, err = s.eventMessage(ctx, client, request.eventDetailsRequest, previous, ""); err != nil {
		writeEventError(w, err)
		return
	}
	message, err := client.BuildEventEdit(ctx, info, event)
	if err != nil {
		writeEventError(w, err)
		return
	}
	receipt, err := s.mutateTextSend(ctx, client, target.chat, message, whatsmeow.SendRequestExtra{})
	if err != nil {
		writeEventError(w, err)
		return
	}
	s.saveSentEvent(ctx, client, target.chat, info.ID, event)
	writeJSON(w, http.StatusOK, eventSendResponse{OutboundSendResponse: s.outboundSendResponse(target.chat, receipt), JoinLink: event.GetJoinLink()})
}

type carouselRequest struct {
	ChatID         string `json:"chatId"`
	IdempotencyKey string `json:"idempotencyKey"`
	// StanzaID is the ID a flow prompt reserved for this carousel; replies quote it.
	StanzaID string `json:"stanzaId"`
	Body     string `json:"body"`
	Cards    []struct {
		ImageID     string `json:"imageId"`
		Description string `json:"description"`
		Choices     []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"choices"`
	} `json:"cards"`
}

// carouselImage reuses an image message the native session holds for this chat: the card
// points at the image already on WhatsApp's media servers.
func (s *Server) carouselImage(ctx context.Context, client *whatsmeow.Client, chat types.JID, imageID string) (*waE2E.ImageMessage, error) {
	target, err := s.chatMessageTarget(ctx, client, chat, imageID)
	if err != nil {
		return nil, err
	}
	if card := s.heldCarouselImage(ctx, target); card != nil {
		return card, nil
	}
	if s.fetchFromPrimary(ctx, client, []parsedSerializedMessageID{target}) > 0 {
		if card := carouselCardImage(s.heldMessage(target)); card != nil {
			return card, nil
		}
	}
	return nil, errors.New("neither this session nor the primary device holds this image message from the conversation")
}

// heldCarouselImage is the card image this session can reuse without asking the primary device: images received
// since it started (the journal), images this account sent (kept 30 days), and recent copies from the primary.
func (s *Server) heldCarouselImage(ctx context.Context, target parsedSerializedMessageID) *waE2E.ImageMessage {
	if card := carouselCardImage(s.heldMessage(target)); card != nil {
		return card
	}
	if target.fromMe {
		return s.sentImage(ctx, target.stanzaID)
	}
	return nil
}

// prefetchCarouselImages asks the primary device once for every card image this session does not hold, so a
// carousel of several cards waits for one round trip at most.
func (s *Server) prefetchCarouselImages(ctx context.Context, client *whatsmeow.Client, chat types.JID, imageIDs []string) {
	missing := []parsedSerializedMessageID{}
	for _, id := range imageIDs {
		target, err := s.chatMessageTarget(ctx, client, chat, id)
		if err == nil && s.heldCarouselImage(ctx, target) == nil {
			missing = append(missing, target)
		}
	}
	if len(missing) > 0 {
		s.fetchFromPrimary(ctx, client, missing)
	}
}

func carouselChatJID(raw string) (types.JID, error) {
	chat, err := parseJID(raw)
	if err != nil {
		return chat, err
	}
	if legacy := pnLookupJID(chat); !legacy.IsEmpty() {
		chat = legacy
	}
	return chat.ToNonAD(), nil
}

func (s *Server) handleCarouselImages(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID   string   `json:"chatId"`
		ImageIDs []string `json:"imageIds"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	chat, err := carouselChatJID(request.ChatID)
	if err != nil || len(request.ImageIDs) == 0 {
		writeJSON(w, http.StatusOK, map[string]bool{"available": false})
		return
	}
	s.prefetchCarouselImages(r.Context(), client, chat, request.ImageIDs)
	for _, id := range request.ImageIDs {
		if _, err := s.carouselImage(r.Context(), client, chat, id); err != nil {
			writeJSON(w, http.StatusOK, map[string]bool{"available": false})
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"available": true})
}

func carouselQuickReply(id, title string) (*waE2E.InteractiveMessage_NativeFlowMessage_NativeFlowButton, error) {
	if id == "" || len(id) > 100 || strings.TrimSpace(title) == "" || utf8.RuneCountInString(title) > 80 {
		return nil, errors.New("each carousel button needs an ID and a title")
	}
	params, err := json.Marshal(map[string]string{"display_text": title, "id": id})
	if err != nil {
		return nil, err
	}
	return &waE2E.InteractiveMessage_NativeFlowMessage_NativeFlowButton{
		Name: proto.String("quick_reply"), ButtonParamsJSON: proto.String(string(params)),
	}, nil
}

func (s *Server) handleSendCarousel(w http.ResponseWriter, r *http.Request) {
	var request carouselRequest
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	client, err := s.requireClient()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	chat, err := carouselChatJID(request.ChatID)
	if err != nil || (chat.Server != types.GroupServer && chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer) {
		writeCodedError(w, http.StatusBadRequest, "carousel_invalid", "A group or contact destination is required.")
		return
	}
	body := strings.TrimSpace(request.Body)
	if body == "" || utf8.RuneCountInString(body) > 1024 || len(request.Cards) < 2 || len(request.Cards) > 10 {
		writeCodedError(w, http.StatusBadRequest, "carousel_invalid", "A carousel needs a text and two to ten cards.")
		return
	}
	ctx := r.Context()
	imageIDs := make([]string, 0, len(request.Cards))
	for _, requested := range request.Cards {
		imageIDs = append(imageIDs, requested.ImageID)
	}
	s.prefetchCarouselImages(ctx, client, chat, imageIDs)
	cards := make([]*waE2E.InteractiveMessage, 0, len(request.Cards))
	seen := map[string]bool{}
	for _, requested := range request.Cards {
		if len(requested.Choices) < 1 || len(requested.Choices) > 3 || strings.TrimSpace(requested.Description) == "" ||
			utf8.RuneCountInString(requested.Description) > 1024 {
			writeCodedError(w, http.StatusBadRequest, "carousel_invalid", "Each card needs a description and one to three buttons.")
			return
		}
		image, err := s.carouselImage(ctx, client, chat, requested.ImageID)
		if err != nil {
			writeCodedError(w, http.StatusConflict, "carousel_image_unavailable", err.Error())
			return
		}
		buttons := make([]*waE2E.InteractiveMessage_NativeFlowMessage_NativeFlowButton, 0, len(requested.Choices))
		for _, choice := range requested.Choices {
			if seen[choice.ID] {
				writeCodedError(w, http.StatusBadRequest, "carousel_invalid", "Use a unique reply ID for every button.")
				return
			}
			seen[choice.ID] = true
			button, err := carouselQuickReply(choice.ID, choice.Title)
			if err != nil {
				writeCodedError(w, http.StatusBadRequest, "carousel_invalid", err.Error())
				return
			}
			buttons = append(buttons, button)
		}
		cards = append(cards, &waE2E.InteractiveMessage{
			Header: &waE2E.InteractiveMessage_Header{
				HasMediaAttachment: proto.Bool(true),
				Media:              &waE2E.InteractiveMessage_Header_ImageMessage{ImageMessage: image},
			},
			Body: &waE2E.InteractiveMessage_Body{Text: proto.String(requested.Description)},
			InteractiveMessage: &waE2E.InteractiveMessage_NativeFlowMessage_{NativeFlowMessage: &waE2E.InteractiveMessage_NativeFlowMessage{
				Buttons: buttons, MessageVersion: proto.Int32(1),
			}},
		})
	}
	message := &waE2E.Message{InteractiveMessage: &waE2E.InteractiveMessage{
		Body: &waE2E.InteractiveMessage_Body{Text: proto.String(body)},
		InteractiveMessage: &waE2E.InteractiveMessage_CarouselMessage_{CarouselMessage: &waE2E.InteractiveMessage_CarouselMessage{
			Cards: cards, MessageVersion: proto.Int32(1),
		}},
	}}
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if request.StanzaID != "" {
		if !reservedStanzaID.MatchString(request.StanzaID) {
			writeCodedError(w, http.StatusBadRequest, "carousel_invalid", "The reserved message ID is invalid.")
			return
		}
		extra.ID = types.MessageID(request.StanzaID)
	}
	// Without a biz node a carousel is accepted but never shown (its buttons are on the cards).
	nodes := []waBinary.Node{{Tag: "biz", Content: []waBinary.Node{{Tag: "interactive", Attrs: waBinary.Attrs{"type": "native_flow", "v": "1"},
		Content: []waBinary.Node{{Tag: "native_flow", Attrs: waBinary.Attrs{"name": "mixed", "v": "9"}}}}}}}
	extra.AdditionalNodes = &nodes
	receipt, err := s.mutateTextSend(ctx, client, chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeAcceptedNativePrompt(chat, receipt, message)
	writeJSON(w, http.StatusOK, s.outboundSendResponse(chat, receipt))
}
