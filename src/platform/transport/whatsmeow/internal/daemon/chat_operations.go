package daemon

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waServerSync"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

// Conversation and message operations that WhatsApp Web used to provide to the
// operator console: native sends (location, contact cards), chat presence,
// synchronized chat state (archive, pin, read, clear, labels) and message
// actions (react, forward, star, keep, info, delete for this account).

type chatOperationRequest struct {
	ChatID            string   `json:"chatId"`
	Kind              string   `json:"kind"`
	MessageID         string   `json:"messageId"`
	Action            string   `json:"action"`
	Emoji             *string  `json:"emoji"`
	DestinationChatID string   `json:"destinationChatId"`
	Latitude          *float64 `json:"latitude"`
	Longitude         *float64 `json:"longitude"`
	Name              string   `json:"name"`
	Address           string   `json:"address"`
	VCards            []string `json:"vcards"`
	LabelIDs          []string `json:"labelIds"`
	IdempotencyKey    string   `json:"idempotencyKey"`
	// A location or contact card sent as a reply quotes like every other send.
	QuotedMessageID string                 `json:"quotedMessageId"`
	QuoteRequired   bool                   `json:"quoteRequired"`
	QuoteSnapshot   *rpc.SendQuoteSnapshot `json:"quoteSnapshot,omitempty"`
}

// The console reports at most this many receipts per message.
const maxMessageReceiptMessages = 4096

type messageReceiptRow struct {
	Wid string `json:"id"`
	At  int64  `json:"t"`
}

type messageReceiptEntry struct {
	delivered map[string]int64
	read      map[string]int64
	played    map[string]int64
}

// messageReceiptLedger keeps the receipts this session observed for recent messages.
type messageReceiptLedger struct {
	mu      sync.Mutex
	entries map[string]*messageReceiptEntry
	order   []string
}

// Receipts are keyed by stanza ID: a private chat's receipts can arrive under the
// peer's phone-number or LID address.
func receiptLedgerKey(id types.MessageID) string {
	return string(id)
}

func (l *messageReceiptLedger) note(receipt *events.Receipt) {
	// Receipts from this account's own devices describe this account, not the recipients.
	if receipt == nil || receipt.IsFromMe {
		return
	}
	var bucket func(*messageReceiptEntry) map[string]int64
	switch receipt.Type {
	case types.ReceiptTypeDelivered:
		bucket = func(entry *messageReceiptEntry) map[string]int64 { return entry.delivered }
	case types.ReceiptTypeRead:
		bucket = func(entry *messageReceiptEntry) map[string]int64 { return entry.read }
	case types.ReceiptTypePlayed:
		bucket = func(entry *messageReceiptEntry) map[string]int64 { return entry.played }
	default:
		return
	}
	who := platformUserWid(receipt.Sender)
	if who == "" {
		return
	}
	at := receipt.Timestamp.Unix()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.entries == nil {
		l.entries = make(map[string]*messageReceiptEntry)
	}
	for _, id := range receipt.MessageIDs {
		key := receiptLedgerKey(id)
		entry := l.entries[key]
		if entry == nil {
			entry = &messageReceiptEntry{delivered: map[string]int64{}, read: map[string]int64{}, played: map[string]int64{}}
			l.entries[key] = entry
			l.order = append(l.order, key)
			for len(l.order) > maxMessageReceiptMessages {
				delete(l.entries, l.order[0])
				l.order = l.order[1:]
			}
		}
		if _, seen := bucket(entry)[who]; !seen {
			bucket(entry)[who] = at
		}
	}
}

func receiptRows(values map[string]int64) []messageReceiptRow {
	rows := make([]messageReceiptRow, 0, len(values))
	for who, at := range values {
		rows = append(rows, messageReceiptRow{Wid: who, At: at})
	}
	slices.SortFunc(rows, func(a, b messageReceiptRow) int {
		return cmp.Or(cmp.Compare(a.At, b.At), strings.Compare(a.Wid, b.Wid))
	})
	return rows
}

func (l *messageReceiptLedger) info(id types.MessageID) map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	entry := l.entries[receiptLedgerKey(id)]
	if entry == nil {
		entry = &messageReceiptEntry{}
	}
	// A read or played receipt implies delivery.
	delivered := map[string]int64{}
	for _, source := range []map[string]int64{entry.delivered, entry.read, entry.played} {
		for who, at := range source {
			if previous, ok := delivered[who]; !ok || at < previous {
				delivered[who] = at
			}
		}
	}
	return map[string]any{
		"delivery": receiptRows(delivered),
		"read":     receiptRows(entry.read),
		"played":   receiptRows(entry.played),
		"source":   "native-session",
		// Receipts that arrived before this session started are not known.
		"complete": false,
	}
}

func (s *Server) handlePresenceSubscription(w http.ResponseWriter, r *http.Request) {
	var request struct {
		ChatID string `json:"chatId"`
	}
	if err := decodeRequiredJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "A private chat is required.")
		return
	}
	client, chat, ok := s.clientAndChat(w, request.ChatID)
	if !ok {
		return
	}
	if legacy := pnLookupJID(chat); !legacy.IsEmpty() {
		chat = legacy
	}
	if chat.Server != types.DefaultUserServer && chat.Server != types.HiddenUserServer {
		writeError(w, http.StatusBadRequest, "A private chat is required.")
		return
	}
	if err := client.SubscribePresence(r.Context(), chat.ToNonAD()); err != nil {
		writeProviderError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
}

func (s *Server) handleChatOperation(w http.ResponseWriter, r *http.Request) {
	var request chatOperationRequest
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
	ctx := r.Context()
	switch request.Kind {
	case "inspect":
		s.inspectChat(ctx, w, client, chat)
	case "location", "contacts":
		s.sendChatContent(ctx, w, client, chat, request)
	case "typing", "recording", "clear-presence":
		state, media := types.ChatPresenceComposing, types.ChatPresenceMediaText
		if request.Kind == "recording" {
			media = types.ChatPresenceMediaAudio
		} else if request.Kind == "clear-presence" {
			state = types.ChatPresencePaused
		}
		if err := client.SendChatPresence(ctx, chat, state, media); err != nil {
			writeProviderError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
	case "archive", "unarchive", "pin", "unpin", "read", "unread", "clear":
		s.applyChatState(ctx, w, client, chat, request.Kind)
	case "labels":
		s.setChatLabels(ctx, w, client, chat, request.LabelIDs)
	case "message":
		s.operateChatMessage(ctx, w, client, chat, request)
	default:
		writeError(w, http.StatusBadRequest, "unknown conversation operation: "+request.Kind)
	}
}

func isBusinessAccount(client *whatsmeow.Client) bool {
	if client == nil || client.Store == nil {
		return false
	}
	switch strings.ToLower(client.Store.Platform) {
	case "smb_android", "smb_ios", "smba", "smbi":
		return true
	}
	return client.Store.BusinessName != ""
}

// latestJournalMessage returns the newest message this session holds for a chat, under any of its addresses.
func (s *Server) latestJournalMessage(chats []types.JID, incomingOnly bool) (types.MessageInfo, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var latest types.MessageInfo
	found := false
	for _, chat := range chats {
		for _, entry := range s.messages[chat.String()] {
			if incomingOnly && entry.info.IsFromMe {
				continue
			}
			if !found || entry.info.Timestamp.After(latest.Timestamp) {
				latest, found = entry.info, true
			}
		}
	}
	return latest, found
}

func (s *Server) chatMessageRange(client *whatsmeow.Client, chat, address types.JID) *waSyncAction.SyncActionMessageRange {
	latest, found := s.latestJournalMessage([]types.JID{chat, address}, false)
	at := time.Now()
	if found && !latest.Timestamp.IsZero() {
		at = latest.Timestamp
	}
	messageRange := &waSyncAction.SyncActionMessageRange{LastMessageTimestamp: proto.Int64(at.Unix())}
	if found {
		sender := latest.Sender
		if latest.IsFromMe {
			sender = types.EmptyJID
		}
		messageRange.Messages = []*waSyncAction.SyncActionMessage{{
			Key:       client.BuildMessageKey(address, sender, latest.ID),
			Timestamp: proto.Int64(at.Unix()),
		}}
	}
	return messageRange
}

func (s *Server) applyChatState(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, chat types.JID, kind string) {
	address := appStateChatAddress(ctx, client, chat)
	var patch appstate.PatchInfo
	switch kind {
	case "archive", "unarchive":
		patch = appstate.BuildArchive(address, kind == "archive", time.Time{}, nil)
		patch.Mutations[0].Value.ArchiveChatAction.MessageRange = s.chatMessageRange(client, chat, address)
	case "pin", "unpin":
		patch = appstate.BuildPin(address, kind == "pin")
	case "read", "unread":
		patch = appstate.BuildMarkChatAsRead(address, kind == "read", time.Time{}, nil)
		patch.Mutations[0].Value.MarkChatAsReadAction.MessageRange = s.chatMessageRange(client, chat, address)
	case "clear":
		// As in WhatsApp Web's default: keep starred messages and downloaded media.
		patch = appstate.PatchInfo{Type: appstate.WAPatchRegularHigh, Mutations: []appstate.MutationInfo{{
			Index:     []string{appstate.IndexClearChat, address.String(), "0", "0"},
			Version:   6,
			Operation: waServerSync.SyncdMutation_SET,
			Value: &waSyncAction.SyncActionValue{ClearChatAction: &waSyncAction.ClearChatAction{
				MessageRange: s.chatMessageRange(client, chat, address),
			}},
		}}}
	}
	if err := client.SendAppState(ctx, patch); err != nil {
		writeProviderError(w, err)
		return
	}
	if kind == "read" {
		// Mark the newest received message read too, as opening the chat would.
		if latest, found := s.latestJournalMessage([]types.JID{chat, address}, true); found {
			sender := types.EmptyJID
			if latest.Chat.Server == types.GroupServer {
				sender = latest.Sender.ToNonAD()
			}
			if err := s.mutateMarkRead(ctx, client, []types.MessageID{latest.ID}, time.Now(), latest.Chat, sender); err != nil {
				writeProviderError(w, err)
				return
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
}

func (s *Server) chatLabels(ctx context.Context, client *whatsmeow.Client, address types.JID) (map[string][]types.JID, *nativeOrganizationSnapshot, error) {
	snapshot, err := s.readNativeOrganization(ctx, client, false)
	if err != nil {
		return nil, nil, err
	}
	addresses := jidAliases(address)
	if isSaveableContactJID(address) {
		alias, err := verifiedPNLIDAlias(ctx, client, address)
		if err != nil {
			return nil, nil, err
		}
		addresses = appendUniqueJIDAliases(addresses, alias)
	}
	return businessLabelMemberships(snapshot, addresses), snapshot, nil
}

func businessLabelMemberships(snapshot *nativeOrganizationSnapshot, addresses []types.JID) map[string][]types.JID {
	labels := make(map[string][]types.JID)
	for id, members := range snapshot.members {
		if !isBusinessChatLabel(snapshot.lists[id]) {
			continue
		}
		for _, address := range addresses {
			if members[address] {
				labels[id] = append(labels[id], address)
			}
		}
	}
	return labels
}

func (s *Server) setChatLabels(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, chat types.JID, requested []string) {
	if !isBusinessAccount(client) {
		writeCodedError(w, http.StatusConflict, "business_account_required", "Conversation labels require a connected WhatsApp Business account.")
		return
	}
	s.chatOrganizationMu.Lock()
	defer s.chatOrganizationMu.Unlock()
	address := appStateChatAddress(ctx, client, chat)
	current, snapshot, err := s.chatLabels(ctx, client, address)
	if err != nil {
		writeProviderError(w, err)
		return
	}
	wanted := map[string]bool{}
	for _, id := range requested {
		id = strings.TrimSpace(id)
		if !isBusinessChatLabel(snapshot.lists[id]) {
			writeError(w, http.StatusBadRequest, "unknown WhatsApp label: "+id)
			return
		}
		wanted[id] = true
	}
	patch := appstate.PatchInfo{Type: appstate.WAPatchRegular}
	for id := range wanted {
		if len(current[id]) == 0 {
			patch.Mutations = append(patch.Mutations, appstate.BuildLabelChat(address, id, true).Mutations...)
		}
	}
	for id, addresses := range current {
		if !wanted[id] {
			for _, memberAddress := range addresses {
				patch.Mutations = append(patch.Mutations, appstate.BuildLabelChat(memberAddress, id, false).Mutations...)
			}
		}
	}
	if len(patch.Mutations) > 0 {
		if err := client.SendAppStateAtVersion(ctx, patch, snapshot.version); err != nil {
			writeProviderError(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
}

func (s *Server) inspectChat(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, chat types.JID) {
	address := appStateChatAddress(ctx, client, chat)
	result := map[string]any{"source": "whatsmeow"}
	if settings, err := client.Store.ChatSettings.GetChatSettings(ctx, address); err == nil {
		result["archived"] = settings.Archived
		result["pinned"] = settings.Pinned
		muted := !settings.MutedUntil.IsZero() && settings.MutedUntil.After(time.Now())
		result["muted"] = muted
		if muted {
			result["mutedUntil"] = settings.MutedUntil.UTC()
		}
	} else {
		writeProviderError(w, err)
		return
	}
	if chat.Server == types.GroupServer {
		if info, err := client.GetGroupInfo(ctx, chat); err == nil {
			result["name"] = info.Name
			admin := false
			botAliases := s.currentBotAliasJIDs()
			for _, participant := range info.Participants {
				if groupParticipantMatchesAnyBotAlias(&participant, botAliases) {
					admin = participant.IsAdmin || participant.IsSuperAdmin
				}
			}
			result["readOnly"] = info.IsAnnounce && !admin
		}
	} else if contact, err := client.Store.Contacts.GetContact(ctx, chat); err == nil {
		result["name"] = firstNonEmptyString(contact.FullName, contact.PushName, contact.BusinessName)
		result["readOnly"] = false
	}
	if labels, _, err := s.chatLabels(ctx, client, address); err == nil {
		ids := make([]string, 0, len(labels))
		for id := range labels {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		result["labels"] = ids
	}
	writeJSON(w, http.StatusOK, result)
}

var vCardNameEscapes = strings.NewReplacer(`\\`, `\`, `\n`, "\n", `\N`, "\n", `\,`, ",", `\;`, ";")

// vCardDisplayName reads the formatted name from a vCard, as WhatsApp shows it on the card.
func vCardDisplayName(card string) string {
	for _, line := range strings.Split(strings.ReplaceAll(card, "\r\n", "\n"), "\n") {
		name, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		field := strings.ToUpper(strings.TrimSpace(strings.SplitN(name, ";", 2)[0]))
		if field == "FN" {
			return vCardNameEscapes.Replace(strings.TrimSpace(value))
		}
	}
	return ""
}

func chatContentMessage(request chatOperationRequest) (*waE2E.Message, error) {
	if request.Kind == "location" {
		if request.Latitude == nil || request.Longitude == nil ||
			*request.Latitude < -90 || *request.Latitude > 90 || *request.Longitude < -180 || *request.Longitude > 180 {
			return nil, errors.New("a latitude and longitude are required")
		}
		location := &waE2E.LocationMessage{DegreesLatitude: request.Latitude, DegreesLongitude: request.Longitude}
		if name := strings.TrimSpace(request.Name); name != "" {
			location.Name = proto.String(name)
		}
		if address := strings.TrimSpace(request.Address); address != "" {
			location.Address = proto.String(address)
		}
		return &waE2E.Message{LocationMessage: location}, nil
	}
	if len(request.VCards) == 0 || len(request.VCards) > 20 {
		return nil, errors.New("choose between 1 and 20 contact cards")
	}
	contacts := make([]*waE2E.ContactMessage, 0, len(request.VCards))
	for _, card := range request.VCards {
		name := vCardDisplayName(card)
		if !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(card)), "BEGIN:VCARD") || name == "" || utf8.RuneCountInString(card) > 32000 {
			return nil, errors.New("each contact card must be a vCard with a formatted name")
		}
		contacts = append(contacts, &waE2E.ContactMessage{DisplayName: proto.String(name), Vcard: proto.String(card)})
	}
	if len(contacts) == 1 {
		return &waE2E.Message{ContactMessage: contacts[0]}, nil
	}
	return &waE2E.Message{ContactsArrayMessage: &waE2E.ContactsArrayMessage{
		DisplayName: proto.String(fmt.Sprintf("%d contacts", len(contacts))),
		Contacts:    contacts,
	}}, nil
}

// setChatContentContext puts a send's quote on the location or contact card it sends.
func setChatContentContext(message *waE2E.Message, info *waE2E.ContextInfo) {
	if info == nil {
		return
	}
	switch {
	case message.GetLocationMessage() != nil:
		message.LocationMessage.ContextInfo = info
	case message.GetContactMessage() != nil:
		message.ContactMessage.ContextInfo = info
	case message.GetContactsArrayMessage() != nil:
		message.ContactsArrayMessage.ContextInfo = info
	}
}

func (s *Server) sendChatContent(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, chat types.JID, request chatOperationRequest) {
	message, err := chatContentMessage(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	// The same quote a text send carries: a group reply shows the message it answers.
	contextInfo, err := sendContextInfo(request.QuotedMessageID, request.QuoteRequired, nil, false, nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	contextInfo, err = s.hydrateSendQuote(ctx, chat, contextInfo, request.QuotedMessageID, request.QuoteRequired, request.QuoteSnapshot)
	if err != nil {
		writeCodedError(w, http.StatusBadRequest, "quote_unavailable", err.Error())
		return
	}
	setChatContentContext(message, contextInfo)
	extra, err := idempotentSendRequestExtra(chat, request.IdempotencyKey)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	receipt, err := s.mutateTextSend(ctx, client, chat, message, extra)
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeAcceptedNativePrompt(chat, receipt, message)
	response := s.outboundSendResponse(chat, receipt)
	writeJSON(w, http.StatusOK, map[string]any{
		"providerMessageId": response.MessageID,
		"messageId":         response.MessageID,
		"remoteChatId":      response.RemoteChatID,
		"acceptedAt":        response.AcceptedAt,
	})
}

// chatMessageTarget resolves a serialized message ID in this chat to its native key parts.
func (s *Server) chatMessageTarget(ctx context.Context, client *whatsmeow.Client, chat types.JID, raw string) (parsedSerializedMessageID, error) {
	target, err := parseSerializedMessageID(raw)
	if err != nil {
		return target, err
	}
	targetChat := target.chat.ToNonAD()
	if legacy := pnLookupJID(targetChat); !legacy.IsEmpty() {
		targetChat = legacy
	}
	if targetChat != chat && appStateChatAddress(ctx, client, targetChat) != appStateChatAddress(ctx, client, chat) {
		return target, errors.New("the message does not belong to this conversation")
	}
	if chat.Server == types.GroupServer {
		target, journalAuthoritative, err := s.canonicalGroupMessageActionTarget(raw)
		if err != nil {
			return target, err
		}
		return resolveGroupMessageActionTarget(ctx, client, target, journalAuthoritative)
	}
	target.chat = targetChat
	return target, nil
}

// targetSender is the key sender whatsmeow's builders expect: empty for this account's messages,
// the participant in groups and the peer in private chats.
func (target parsedSerializedMessageID) targetSender() types.JID {
	switch {
	case target.fromMe:
		return types.EmptyJID
	case target.chat.Server == types.GroupServer:
		return target.sender.ToNonAD()
	default:
		return target.chat.ToNonAD()
	}
}

func (s *Server) journalEntry(target parsedSerializedMessageID) (journalMessage, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.messages[target.chat.String()] {
		if string(entry.info.ID) == target.stanzaID {
			return entry, true
		}
	}
	return journalMessage{}, false
}

func (s *Server) operateChatMessage(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, chat types.JID, request chatOperationRequest) {
	target, err := s.chatMessageTarget(ctx, client, chat, request.MessageID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	id := types.MessageID(target.stanzaID)
	switch request.Action {
	case "react":
		if request.Emoji == nil {
			writeError(w, http.StatusBadRequest, "choose a reaction")
			return
		}
		message := client.BuildReaction(target.chat, target.targetSender(), id, *request.Emoji)
		receipt, err := s.mutateTextSend(ctx, client, target.chat, message, whatsmeow.SendRequestExtra{})
		if err != nil {
			writeSendError(w, err)
			return
		}
		s.observeAcceptedMessageMutation(target, receipt, message)
		writeJSON(w, http.StatusOK, map[string]any{
			"completed":         true,
			"reactionMessageId": s.outboundSendResponse(target.chat, receipt).MessageID,
		})
	case "forward":
		s.forwardChatMessage(ctx, w, client, target, request.DestinationChatID)
	case "keep", "unkeep":
		keepType := waE2E.KeepType_KEEP_FOR_ALL
		if request.Action == "unkeep" {
			keepType = waE2E.KeepType_UNDO_KEEP_FOR_ALL
		}
		message := &waE2E.Message{KeepInChatMessage: &waE2E.KeepInChatMessage{
			Key:         client.BuildMessageKey(target.chat, target.targetSender(), id),
			KeepType:    keepType.Enum(),
			TimestampMS: proto.Int64(time.Now().UnixMilli()),
		}}
		receipt, err := s.mutateTextSend(ctx, client, target.chat, message, whatsmeow.SendRequestExtra{})
		if err != nil {
			writeSendError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"completed": true, "notice": s.acceptedChatNotice(target, receipt, message)})
	case "star", "unstar":
		address := appStateChatAddress(ctx, client, target.chat)
		starred := request.Action == "star"
		patch := appstate.PatchInfo{Type: appstate.WAPatchRegularHigh, Timestamp: time.Now(), Mutations: []appstate.MutationInfo{{
			Index:     messageAppStateIndex(appstate.IndexStar, address, target),
			Version:   2,
			Operation: waServerSync.SyncdMutation_SET,
			Value:     &waSyncAction.SyncActionValue{StarAction: &waSyncAction.StarAction{Starred: &starred}},
		}}}
		if err := client.SendAppState(ctx, patch); err != nil {
			writeProviderError(w, err)
			return
		}
		star := s.mapMessageStar(&events.Star{
			ChatJID: address, MessageID: target.stanzaID, IsFromMe: target.fromMe,
			Timestamp: patch.Timestamp, Action: &waSyncAction.StarAction{Starred: &starred},
		})
		s.publish(rpc.Event{Type: "message_star", MessageStar: star})
		writeJSON(w, http.StatusOK, map[string]any{"completed": true, "messageStar": star})
	case "delete-local":
		address := appStateChatAddress(ctx, client, target.chat)
		action := &waSyncAction.DeleteMessageForMeAction{DeleteMedia: proto.Bool(false)}
		if entry, found := s.journalEntry(target); found && !entry.info.Timestamp.IsZero() {
			action.MessageTimestamp = proto.Int64(entry.info.Timestamp.Unix())
		}
		patch := appstate.PatchInfo{Type: appstate.WAPatchRegularHigh, Mutations: []appstate.MutationInfo{{
			Index:     messageAppStateIndex(appstate.IndexDeleteMessageForMe, address, target),
			Version:   3,
			Operation: waServerSync.SyncdMutation_SET,
			Value:     &waSyncAction.SyncActionValue{DeleteMessageForMeAction: action},
		}}}
		if err := client.SendAppState(ctx, patch); err != nil {
			writeProviderError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"completed": true})
	case "info":
		if !target.fromMe {
			writeError(w, http.StatusBadRequest, "delivery information is available for this account's messages")
			return
		}
		writeJSON(w, http.StatusOK, s.receipts.info(id))
	default:
		writeError(w, http.StatusBadRequest, "unknown message operation: "+request.Action)
	}
}

// messageAppStateIndex is a synchronized message action's index: the chat, the stanza ID, whether
// this account sent the message, and the sender in a group ("0" for this account and private chats).
func messageAppStateIndex(action string, address types.JID, target parsedSerializedMessageID) []string {
	fromMe, participant := "0", "0"
	if target.fromMe {
		fromMe = "1"
	} else if target.chat.Server == types.GroupServer {
		participant = target.sender.ToNonAD().String()
	}
	return []string{action, address.String(), target.stanzaID, fromMe, participant}
}

// forwardableMessage prepares a received message to be forwarded: media is reused, the
// forwarding flag and score are set, and quotes, mentions and message secrets are dropped.
func forwardableMessage(raw *waE2E.Message) (*waE2E.Message, error) {
	for raw != nil {
		switch {
		case raw.EphemeralMessage != nil:
			raw = raw.EphemeralMessage.Message
			continue
		case raw.ViewOnceMessage != nil, raw.ViewOnceMessageV2 != nil, raw.ViewOnceMessageV2Extension != nil:
			return nil, errors.New("view-once messages cannot be forwarded")
		}
		break
	}
	if raw == nil {
		return nil, errors.New("the message content is unavailable")
	}
	switch {
	case raw.ProtocolMessage != nil, raw.ReactionMessage != nil, raw.EncReactionMessage != nil,
		raw.PollCreationMessage != nil, raw.PollCreationMessageV2 != nil, raw.PollCreationMessageV3 != nil,
		raw.PollUpdateMessage != nil, raw.EventMessage != nil, raw.EncEventResponseMessage != nil,
		raw.SecretEncryptedMessage != nil, raw.KeepInChatMessage != nil, raw.PinInChatMessage != nil:
		return nil, errors.New("this kind of message cannot be forwarded")
	}
	message := proto.Clone(raw).(*waE2E.Message)
	message.MessageContextInfo = nil
	if text := message.GetConversation(); text != "" {
		message.Conversation = nil
		message.ExtendedTextMessage = &waE2E.ExtendedTextMessage{Text: proto.String(text)}
	}
	forwarded := false
	message.ProtoReflect().Range(func(field protoreflect.FieldDescriptor, value protoreflect.Value) bool {
		if field.Kind() != protoreflect.MessageKind || field.IsList() || field.IsMap() {
			return true
		}
		content := value.Message()
		contextField := content.Descriptor().Fields().ByName("contextInfo")
		if contextField == nil || contextField.Kind() != protoreflect.MessageKind {
			return true
		}
		previous := uint32(0)
		if content.Has(contextField) {
			if info, ok := content.Get(contextField).Message().Interface().(*waE2E.ContextInfo); ok {
				previous = info.GetForwardingScore()
			}
		}
		if previous < ^uint32(0) {
			previous++
		}
		info := &waE2E.ContextInfo{IsForwarded: proto.Bool(true), ForwardingScore: proto.Uint32(previous)}
		content.Set(contextField, protoreflect.ValueOfMessage(info.ProtoReflect()))
		forwarded = true
		return false
	})
	if !forwarded {
		return nil, errors.New("this kind of message cannot be forwarded")
	}
	return message, nil
}

func (s *Server) forwardChatMessage(ctx context.Context, w http.ResponseWriter, client *whatsmeow.Client, target parsedSerializedMessageID, destinationID string) {
	destination, err := parseJID(destinationID)
	if err != nil {
		writeError(w, http.StatusBadRequest, "choose a destination")
		return
	}
	if legacy := pnLookupJID(destination); !legacy.IsEmpty() {
		destination = legacy
	}
	destination = destination.ToNonAD()
	raw := s.heldMessage(target)
	if raw == nil && s.fetchFromPrimary(ctx, client, []parsedSerializedMessageID{target}) > 0 {
		raw = s.heldMessage(target)
	}
	if raw == nil {
		writeCodedError(w, http.StatusConflict, "message_unavailable",
			"Neither this session nor the primary device returned the original message, so it cannot be forwarded with its media.")
		return
	}
	message, err := forwardableMessage(raw)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	receipt, err := s.mutateTextSend(ctx, client, destination, message, whatsmeow.SendRequestExtra{})
	if err != nil {
		writeSendError(w, err)
		return
	}
	s.observeAcceptedNativePrompt(destination, receipt, message)
	writeJSON(w, http.StatusOK, map[string]any{
		"completed":         true,
		"providerMessageId": s.outboundSendResponse(destination, receipt).MessageID,
	})
}

// commonGroups lists the joined groups that include a contact under any of its addresses.
func commonGroups(ctx context.Context, client *whatsmeow.Client, aliases []types.JID) ([]string, error) {
	groups, err := client.GetJoinedGroups(ctx)
	if err != nil {
		return nil, err
	}
	matches := []string{}
	for _, group := range groups {
		for idx := range group.Participants {
			if groupParticipantMatchesAnyJIDAlias(&group.Participants[idx], aliases) {
				matches = append(matches, group.JID.String())
				break
			}
		}
	}
	slices.Sort(matches)
	return matches, nil
}
