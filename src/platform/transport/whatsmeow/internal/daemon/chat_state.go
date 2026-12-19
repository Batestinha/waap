package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	pointer "go.mau.fi/util/ptr"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"

	"whatsapp-bot-platform/src/platform/transport/whatsmeow/internal/rpc"
)

const chatObservationBatchSize = 128

type chatReceiptBatch struct {
	mu      sync.Mutex
	pending []rpc.ChatReceipt
	timer   *time.Timer
}

func (s *Server) queueChatReceipt(receipt rpc.ChatReceipt) {
	batch := &s.chatReceiptBatch
	batch.mu.Lock()
	defer batch.mu.Unlock()
	batch.pending = append(batch.pending, receipt)
	if len(batch.pending) >= chatObservationBatchSize {
		s.flushChatReceiptsLocked()
	} else if batch.timer == nil {
		batch.timer = time.AfterFunc(50*time.Millisecond, s.flushChatReceipts)
	}
}

func (s *Server) flushChatReceipts() {
	s.chatReceiptBatch.mu.Lock()
	defer s.chatReceiptBatch.mu.Unlock()
	s.flushChatReceiptsLocked()
}

func (s *Server) flushChatReceiptsLocked() {
	batch := &s.chatReceiptBatch
	if batch.timer != nil {
		batch.timer.Stop()
		batch.timer = nil
	}
	if len(batch.pending) != 0 {
		s.publish(rpc.Event{Type: "receipt", Receipts: batch.pending})
		batch.pending = nil
	}
}

func stateTime(at time.Time) string {
	return at.UTC().Format(time.RFC3339Nano)
}

// Preserve the platform's phone-number spelling and use the persisted LID map
// when available. SenderAlt is already trusted transport evidence.
func chatStateAddress(ctx context.Context, lids store.LIDStore, jid, alternate types.JID) (id, alias string) {
	jid = jid.ToNonAD()
	if jid.Server == types.HostedLIDServer {
		jid.Server = types.HiddenUserServer
	}
	if jid.Server == types.HostedServer {
		jid.Server = types.DefaultUserServer
	}
	switch jid.Server {
	case types.HiddenUserServer:
		if pn := pnLookupJID(alternate); !pn.IsEmpty() {
			return platformUserWid(pn), platformUserWid(jid)
		}
		if lids != nil {
			if pn, err := lids.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
				return platformUserWid(pn), platformUserWid(jid)
			}
		}
	case types.DefaultUserServer, types.LegacyUserServer:
		if alternate.Server == types.HiddenUserServer {
			return platformUserWid(jid), platformUserWid(alternate)
		}
		if lids != nil {
			if lid, err := lids.GetLIDForPN(ctx, pnLookupJID(jid)); err == nil && !lid.IsEmpty() {
				return platformUserWid(jid), platformUserWid(lid)
			}
		}
	}
	id, _ = chatListID(jid)
	return id, ""
}

func (s *Server) chatStateIdentity() (store.LIDStore, []types.JID) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil || s.client.Store == nil || s.client.Store.ID == nil {
		return nil, nil
	}
	device := s.client.Store
	return device.LIDs, []types.JID{*device.ID, device.LID}
}

// A private peer's chat can advance its read marker from a verified phone
// envelope. Keep the existing primary-phone flag's narrower command semantics.
func primaryPhonePrivateChatState(event *events.Message, ingested messageIngestResult, lids store.LIDStore, ownAliases func() []types.JID) *rpc.ChatState {
	if ingested.message.FromPrimaryPhone || ingested.messageKind != rpc.MessageKindContent ||
		!isSaveableContactJID(event.Info.Chat.ToNonAD()) || event.Info.Timestamp.IsZero() {
		return nil
	}
	if _, ok := ownPrimaryPhoneEnvelope(event, ownAliases); !ok {
		return nil
	}
	id, _ := chatStateAddress(context.Background(), lids, event.Info.Chat, event.Info.RecipientAlt)
	if id == "" {
		return nil
	}
	at := stateTime(event.Info.Timestamp)
	return &rpc.ChatState{ChatID: id, At: at, ReadThroughAt: at, MarkedUnread: pointer.Ptr(false)}
}

func (s *Server) mapChatReceipt(event *events.Receipt) (*rpc.ChatReceipt, *rpc.ChatState) {
	if event == nil || event.Timestamp.IsZero() || len(event.MessageIDs) == 0 {
		return nil, nil
	}
	ctx := context.Background()
	lids, own := s.chatStateIdentity()
	chatAlt := event.RecipientAlt
	if !event.IsGroup && !event.IsFromMe {
		chatAlt = event.SenderAlt
	}
	chatID, _ := chatStateAddress(ctx, lids, event.Chat, chatAlt)
	if chatID == "" {
		return nil, nil
	}
	self := event.IsFromMe
	// Grouped receipts fill Sender after whatsmeow computes IsFromMe.
	for _, jid := range own {
		self = self || sameNonADJID(event.Sender, jid) || sameNonADJID(event.SenderAlt, jid)
	}
	at := stateTime(event.Timestamp)
	if event.Type == types.ReceiptTypeReadSelf || (self && event.Type == types.ReceiptTypeRead) {
		return nil, &rpc.ChatState{ChatID: chatID, At: at, ReadThroughAt: at, MarkedUnread: pointer.Ptr(false)}
	}
	if self {
		return nil, nil
	}
	var kind string
	switch event.Type {
	case types.ReceiptTypeDelivered:
		kind = "delivered"
	case types.ReceiptTypeRead:
		kind = "read"
	case types.ReceiptTypePlayed:
		kind = "played"
	default:
		return nil, nil
	}
	participant, alias := chatStateAddress(ctx, lids, event.Sender, event.SenderAlt)
	if participant == "" {
		return nil, nil
	}
	return &rpc.ChatReceipt{ChatID: chatID, MessageIDs: event.MessageIDs, Participant: participant, ParticipantAlias: alias, Type: kind, At: at}, nil
}

func muteState(at time.Time) **string {
	var value *string
	if !at.IsZero() {
		value = pointer.Ptr(stateTime(at))
	}
	return &value
}

func (s *Server) mapMessageStar(event *events.Star) *rpc.MessageStar {
	if event.Action == nil || event.Action.Starred == nil || event.MessageID == "" || event.Timestamp.IsZero() {
		return nil
	}
	lids, _ := s.chatStateIdentity()
	chatID, _ := chatStateAddress(context.Background(), lids, event.ChatJID, types.EmptyJID)
	if chatID == "" {
		return nil
	}
	return &rpc.MessageStar{
		ChatID: chatID, StanzaID: event.MessageID, FromMe: event.IsFromMe,
		Starred: event.Action.GetStarred(), At: stateTime(event.Timestamp),
	}
}

func (s *Server) mapChatAppState(event any) *rpc.ChatState {
	var (
		jid   types.JID
		at    time.Time
		state rpc.ChatState
	)
	switch e := event.(type) {
	case *events.Pin:
		if e.Action == nil || e.Action.Pinned == nil {
			return nil
		}
		jid, at, state.FromFullSync, state.Pinned = e.JID, e.Timestamp, e.FromFullSync, e.Action.Pinned
	case *events.Mute:
		if e.Action == nil || e.Action.Muted == nil {
			return nil
		}
		jid, at, state.FromFullSync = e.JID, e.Timestamp, e.FromFullSync
		var until time.Time
		if e.Action.GetMuted() {
			end := e.Action.GetMuteEndTimestamp()
			if end < 0 {
				until = store.MutedForever
			} else if end > 0 {
				until = time.UnixMilli(end)
			} else {
				return nil
			}
		}
		state.MutedUntil = muteState(until)
	case *events.Archive:
		if e.Action == nil || e.Action.Archived == nil {
			return nil
		}
		jid, at, state.FromFullSync, state.Archived = e.JID, e.Timestamp, e.FromFullSync, e.Action.Archived
	case *events.MarkChatAsRead:
		if e.Action == nil || e.Action.Read == nil {
			return nil
		}
		jid, at, state.FromFullSync = e.JID, e.Timestamp, e.FromFullSync
		state.MarkedUnread = pointer.Ptr(!e.Action.GetRead())
		if e.Action.GetRead() {
			through := at
			if stamp := e.Action.GetMessageRange().GetLastMessageTimestamp(); stamp > 0 && stamp <= at.Unix() {
				through = time.Unix(stamp, 0)
			}
			state.ReadThroughAt = stateTime(through)
		}
	default:
		return nil
	}
	if at.UnixMilli() <= 0 {
		return nil
	}
	lids, _ := s.chatStateIdentity()
	state.ChatID, _ = chatStateAddress(context.Background(), lids, jid, types.EmptyJID)
	if state.ChatID == "" {
		return nil
	}
	state.At = stateTime(at)
	return &state
}

func (s *Server) publishHistoryUnread(event *events.HistorySync) {
	data := event.Data
	if data == nil || data.SyncType == nil {
		return
	}
	switch data.GetSyncType() {
	case waHistorySync.HistorySync_FULL, waHistorySync.HistorySync_INITIAL_BOOTSTRAP, waHistorySync.HistorySync_RECENT:
	default:
		return
	}
	lids, _ := s.chatStateIdentity()
	batch := make([]rpc.ChatState, 0, chatObservationBatchSize)
	for _, conversation := range data.GetConversations() {
		if conversation.UnreadCount == nil && conversation.MarkedAsUnread == nil {
			continue
		}
		jid, err := types.ParseJID(conversation.GetID())
		if err != nil {
			continue
		}
		id, _ := chatStateAddress(context.Background(), lids, jid, types.EmptyJID)
		stamp := max(conversation.GetConversationTimestamp(), conversation.GetLastMsgTimestamp())
		if id == "" || stamp > 253402300799 {
			continue
		}
		// With no provider timestamp the seed may fill a gap, but cannot supersede live state.
		batch = append(batch, rpc.ChatState{ChatID: id, At: stateTime(time.Unix(int64(stamp), 0)), FromFullSync: data.GetSyncType() == waHistorySync.HistorySync_FULL,
			SeededUnread: conversation.UnreadCount, MarkedUnread: conversation.MarkedAsUnread})
		if len(batch) == chatObservationBatchSize {
			s.publish(rpc.Event{Type: "chat_state", ChatStates: batch})
			batch = make([]rpc.ChatState, 0, chatObservationBatchSize)
		}
	}
	if len(batch) > 0 {
		s.publish(rpc.Event{Type: "chat_state", ChatStates: batch})
	}
}

func (s *Server) handleChatStateSnapshot(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	client := s.client
	local, _ := s.polls.(*sqlPollRegistry)
	s.mu.Unlock()
	result := make([]rpc.ChatState, 0)
	if client == nil || client.Store == nil || client.Store.ID == nil || local == nil {
		writeJSON(w, http.StatusOK, result)
		return
	}
	ctx := r.Context()
	observedAt := stateTime(time.Now())
	// ChatSettings exposes only point reads. Enumerate the same local device
	// store in one read, including chats outside the in-memory history catalog.
	rows, err := local.db.QueryContext(ctx, `SELECT chat_jid, muted_until, pinned, archived
		FROM whatsmeow_chat_settings WHERE our_jid = $1`, client.Store.ID.String())
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("read local chat settings: %v", err))
		return
	}
	type setting struct {
		jid              types.JID
		mutedUntil       int64
		pinned, archived bool
	}
	var settings []setting
	for rows.Next() {
		var raw string
		var item setting
		if err = rows.Scan(&raw, &item.mutedUntil, &item.pinned, &item.archived); err != nil {
			break
		}
		if jid, parseErr := types.ParseJID(raw); parseErr == nil {
			item.jid = jid
			settings = append(settings, item)
		}
	}
	err = errors.Join(err, rows.Err(), rows.Close())
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("read local chat settings: %v", err))
		return
	}
	// The provider applies personal app-state changes under LID if it knows one.
	// If both keys exist, prefer that row, independent of SQL row order.
	positions := make(map[string]int, len(settings))
	for _, item := range settings {
		id, _ := chatStateAddress(ctx, client.Store.LIDs, item.jid, types.EmptyJID)
		if id == "" {
			continue
		}
		var until time.Time
		if item.mutedUntil < 0 {
			until = store.MutedForever
		} else if item.mutedUntil > 0 {
			until = time.Unix(item.mutedUntil, 0)
		}
		state := rpc.ChatState{ChatID: id, At: observedAt, Snapshot: true, Pinned: pointer.Ptr(item.pinned),
			MutedUntil: muteState(until), Archived: pointer.Ptr(item.archived)}
		if pos, ok := positions[id]; ok {
			if item.jid.Server == types.HiddenUserServer {
				result[pos] = state
			}
		} else {
			positions[id] = len(result)
			result = append(result, state)
		}
	}
	writeJSON(w, http.StatusOK, result)
}
